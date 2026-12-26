import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reconcile } from '../src/reconcile.ts';
import type { Tracker } from '../src/tracker.ts';
import { projectRuns, v2Thread } from './v2-fixture.ts';
import type { Config } from '../src/config.ts';
import type { PrTimeline } from '../src/github-client.ts';
import type { ConversationItem, Runtime } from '../src/runtime.ts';
import { Store, type Job } from '../src/store.ts';
import type { Interval } from '../src/timeline.ts';
import { buildTimeReport, formatTimeReport, queryRunTimings, readTiming, sweepTimeReports, timingDetail, timingPath } from '../src/time-report.ts';

// Fixed fixture intervals and a stub tracker, T3 and GitHub. No live services.
const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 10, minute)).toISOString();
const min = (n: number) => n * 60_000;
const local = (kind: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({ kind, start: at(start), end: at(end), phase: 'implement', threadId: 'job', ...extra }) as Interval;
const hosted = (kind: string, start: number, end: number, extra: Record<string, unknown> = {}) => ({ kind, start: at(start), end: at(end), label: 'test', sha: 'abc', ...extra }) as Interval;
const window = { id: 'job-1', createdAt: at(0), completedAt: at(60) };

test('buildTimeReport gives each minute to the first matching bucket and sums to the elapsed time', () => {
  const report = buildTimeReport(window, [
    local('agent', 5, 20),
    local('agent', 15, 17, { phase: 'local-review', threadId: 'child' }),
    local('local-test', 8, 10, { exitCode: 1 }), local('git', 9, 11), local('local-test', 12, 13, { exitCode: 0 }),
    local('awaiting-human', 20, 28),
    hosted('hosted-ci', 25, 32, { conclusion: 'FAILURE' }),
    local('agent', 30, 35, { phase: 'fix-ci' }),
    hosted('hosted-ci-queue', 36, 38), hosted('hosted-ci', 38, 40, { conclusion: 'SUCCESS' }),
    hosted('merge-queue', 26, 47, { conclusion: 'MERGED' }),
    hosted('hosted-review', 39, 45, { label: 'codex', outcome: 'completed' }),
    hosted('hosted-review', 50, 52, { label: 'codex', outcome: 'timed-out' }),
  ], ['example/app#1: unavailable']);
  assert.equal(report.elapsedMs, min(60));
  assert.deepEqual(report.wallClock.map(({ bucket, ms }) => [bucket, ms / 60_000]), [
    ['local-test', 3], ['git', 1], ['agent:implement', 11], ['agent:fix-ci', 5], ['awaiting-human', 8],
    ['hosted-ci', 4], ['hosted-ci-queue', 2], ['merge-queue', 8], ['hosted-review', 2], ['dispatch', 5], ['idle', 11],
  ]);
  assert.deepEqual(formatTimeReport(report).find(row => row.bucket === 'merge-queue'),
    { bucket: 'merge-queue', label: 'Merge queue', ms: min(8), duration: '8 min', share: '13%' });
  assert.equal(report.wallClock.reduce((sum, row) => sum + row.ms, 0), report.elapsedMs);
  assert.deepEqual(report.activity, {
    totals: [
      { bucket: 'local-test', ms: min(3), count: 2 }, { bucket: 'git', ms: min(2), count: 1 },
      { bucket: 'agent:implement', ms: min(15), count: 1 }, { bucket: 'agent:local-review', ms: min(2), count: 1 }, { bucket: 'agent:fix-ci', ms: min(5), count: 1 },
      { bucket: 'awaiting-human', ms: min(8), count: 1 }, { bucket: 'hosted-ci', ms: min(9), count: 2 },
      { bucket: 'hosted-ci-queue', ms: min(2), count: 1 }, { bucket: 'merge-queue', ms: min(21), count: 1 }, { bucket: 'hosted-review', ms: min(8), count: 2 },
    ],
    ci: [{ check: 'test', runs: 2, failures: 1 }],
    reviews: [{ reviewer: 'codex', rounds: 2, completed: 1, timedOut: 1, rateLimited: 0 }],
    localTests: { runs: 2, failures: 1 },
    humanRequests: 1,
  });
  assert.deepEqual(report.errors, ['example/app#1: unavailable']);
});

test('buildTimeReport with no intervals spends the whole run in dispatch', () => {
  const report = buildTimeReport(window, []);
  assert.deepEqual(report.wallClock, [{ bucket: 'dispatch', ms: min(60) }]);
  assert.deepEqual(report.activity, { totals: [], ci: [], reviews: [], localTests: { runs: 0, failures: 0 }, humanRequests: 0 });
});

function fixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-time-report-'));
  const store = new Store(join(dir, 'state'));
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const job = (id: string, extra: Partial<Job> = {}): Job => ({
    id, kind: 'ticket', projectId: 'p', taskId: `task-${id}`, ticketKey: `APP-${id}`, threadId: `thread-${id}`, messageId: 'm', createdAt: at(0), completedAt: at(30),
    state: 'complete', reason: 'Merged', reportPath: join(dir, 'state', 'reports', `${id}.json`), lastPersonalActivity: null, prUrls: ['https://github.com/example/app/pull/1'], ...extra,
  });
  const items: ConversationItem[] = [
    { id: 'u', type: 'user_message', ordinal: 1, runId: 'turn', startedAt: at(2), completedAt: at(2) },
    { id: 'c', type: 'command_execution', ordinal: 2, runId: 'turn', startedAt: at(3), completedAt: at(6), command: { input: 'npm test', exitCode: 0 } },
    { id: 'a', type: 'assistant_message', ordinal: 3, runId: 'turn', startedAt: at(7), completedAt: at(12) },
  ];
  const runtime = { snapshot: async () => ({ runs: [] }), readConversation: async () => ({ items, cursor: null, more: false }) } as unknown as Runtime;
  let githubDown = false;
  const github = { prTimeline: async (): Promise<PrTimeline> => { if (githubDown) throw new Error('GitHub unavailable'); return { commits: [], comments: [], reviews: [], reactions: [], timelineItems: [] }; } };
  const comments: { projectId: string; ticketId: string; body: string; requestId: string }[] = [];
  let trackerDown = false;
  const requests: string[] = [];
  const tracker = { addComment: async (projectId: string, ticketId: string, body: string, requestId: string) => { requests.push(requestId); if (trackerDown) throw new Error('Kanvil unavailable'); comments.push({ projectId, ticketId, body, requestId }); } };
  const c = { discovery: { emptyCooldownHours: 1 }, projects: [{ trackerProjectId: 'p', name: 'Example', key: 'APP', githubRepo: 'example/app' }] } as unknown as Config;
  const sweep = () => sweepTimeReports(c, store, runtime, tracker, github);
  const failures = (id: string) => store.events(100, id).filter(event => event.kind === 'job.timing-failed').map(event => event.data.attempt);
  return { dir, c, runtime, tracker, store, job, comments, requests, sweep, failures, setGitHub: (down: boolean) => { githubDown = down; }, setTracker: (down: boolean) => { trackerDown = down; } };
}

function timingQueryFixture(t: test.TestContext) {
  t.mock.method(Date, 'now', () => Date.parse(at(50)));
  const { c, store, job } = fixture(t);
  const first = job('1'), second = job('2', { createdAt: at(5), state: 'dismissed', completedAt: null, dismissedAt: at(25) });
  store.save(first);
  store.archiveJob(second);
  store.record('job.created', '', {}, second.id, second.createdAt);
  store.save(job('3', { createdAt: at(10), completedAt: null, state: 'waiting', projectId: 'other', kind: 'repair', ticketKey: null }));
  for (const [run, end, tests] of [[first, 30, 8], [second, 25, 2]] as const) {
    const report = buildTimeReport({ ...run, completedAt: at(end) }, [local('local-test', 10, 10 + tests)]);
    fs.writeFileSync(timingPath(run), JSON.stringify({
      ...report, runnerIntervals: [{ label: 'private' }], errors: ['private'],
      wallClock: report.wallClock.map(row => ({ ...row, command: 'private' })), activity: { ...report.activity, phaseKey: 'private' },
    }));
  }
  for (const [phase, minute] of [['merge', 10], ['implement', 5], ['implement', 20]] as const)
    store.record('job.phase', '', { phase }, first.id, at(minute));
  for (const outcome of ['completed', 'failed', 'cancelled']) store.record('thread.run_settled', '', { outcome }, first.id);
  store.record('thread.needs_input', '', { requestId: 'ask' }, first.id);
  store.record('thread.needs_input', '', { requestId: 'ask' }, first.id);
  store.record('thread.needs_input', '', {}, second.id);

  return (input: Parameters<typeof queryRunTimings>[2]) => queryRunTimings(c, store, input);
}

test('run timing pages sum the full selection and return only safe timing and phase fields', t => {
  const query = timingQueryFixture(t);
  const page = query({ state: 'finished', limit: 1, offset: 1 });
  assert.equal(page.total, 2);
  assert.deepEqual(page.runs, [{
    jobId: '1', threadId: 'thread-1', projectId: 'p', project: 'Example', ticketKey: 'APP-1', kind: 'ticket', state: 'complete',
    createdAt: at(0), completedAt: at(30), elapsedMs: min(30), prUrls: ['https://github.com/example/app/pull/1'], hasTiming: true, historyComplete: true, turnFailureCount: 1, needsInputCount: 1,
    phaseMarks: [{ phase: 'implement', at: at(5) }, { phase: 'merge', at: at(10) }, { phase: 'implement', at: at(20) }],
    phaseDurationsMs: { 'pre-mark': min(5), implement: min(15), merge: min(10) },
    wallClock: [{ bucket: 'local-test', ms: min(8) }, { bucket: 'dispatch', ms: min(22) }],
  }]);
  assert.deepEqual(page.aggregate.wallClock.find(row => row.bucket === 'local-test'), { bucket: 'local-test', ms: min(10), share: 0.2 });
  assert.deepEqual(page.aggregate.phaseDurations.find(row => row.phase === 'pre-mark'), { phase: 'pre-mark', ms: min(25), share: 0.5 });
  const settled = query({ jobId: '2', includeActivity: true }).runs[0];
  assert.deepEqual([settled.completedAt, settled.elapsedMs, settled.activity?.localTests.runs], [at(25), min(20), 1]);
  assert.doesNotMatch(JSON.stringify(settled), /private/);
});

test('run timing filters and sorts include active and dismissed runs', t => {
  const query = timingQueryFixture(t);
  const ids = (input: Parameters<typeof query>[0]) => query(input).runs.map(run => run.jobId);
  for (const project of ['p', 'app', 'EXAMPLE/App']) assert.deepEqual(ids({ project }), ['2', '1']);
  assert.deepEqual(ids({ ticket: 'APP-1' }), ['1']);
  const active = query({ state: 'active' });
  assert.deepEqual(active.runs.map(run => [run.jobId, run.elapsedMs, run.phaseDurationsMs]), [['3', min(40), { 'pre-mark': min(40) }]]);
  assert.deepEqual(ids({ state: 'dismissed' }), ['2']);
  assert.deepEqual(ids({ kind: 'repair' }), ['3']);
  assert.deepEqual(ids({ since: at(4), until: at(6) }), ['2']);
  assert.deepEqual(ids({ hasTiming: false }), ['3']);
  assert.deepEqual(ids({ hasPhaseMarks: true }), ['1']);
  assert.deepEqual(ids({ state: 'all', order: 'asc' }), ['1', '2', '3']);
  assert.deepEqual(ids({ state: 'finished', sortBy: 'completedAt' }), ['1', '2']);
  assert.deepEqual(ids({ state: 'finished', sortBy: 'elapsedMs' }), ['1', '2']);
  assert.deepEqual(ids({ state: 'finished', sortBy: 'bucket', sortBucket: 'local-test', order: 'asc' }), ['2', '1']);
  assert.deepEqual(ids({ sortBy: 'phase', sortPhase: 'merge', limit: 1 }), ['1']);
});

test('run timings survive journal retention without double-counting durable milestones', t => {
  const { c, store, job } = fixture(t), run = job('retained');
  store.save(run);
  store.record('job.phase', '', { phase: 'implement' }, run.id, at(5));
  store.record('thread.run_settled', '', { milestoneId: 'turn', outcome: 'failed' }, run.id, at(8));
  store.recordInput(run, 'ask', 'user_input', at(12), 'question');
  store.record('job.phase', '', { phase: 'merge' }, run.id, at(20));
  const read = () => queryRunTimings(c, store, { hasPhaseMarks: true, sortBy: 'phase', sortPhase: 'merge' });
  const before = read();
  assert.deepEqual(before.runs.map(r => [r.turnFailureCount, r.needsInputCount, r.phaseDurationsMs.merge]), [[1, 1, min(10)]]);
  // Advance the real retention trigger past every event for this job in one insert.
  store.db.exec("INSERT INTO events SELECT max(id) + 5000, 'later', 'decision', NULL, '', '{}' FROM events");
  assert.deepEqual(store.events(10, run.id), []);
  const after = read();
  assert.equal(after.total, 1);
  assert.deepEqual(after, before);
});

test('run timings distinguish previously lost phase history from a run with no marks', t => {
  const { c, store, job } = fixture(t), old = job('old');
  store.archiveJob(old);
  store.db.prepare("INSERT INTO milestones VALUES(?, 'turn', 'thread.run_settled', ?, NULL, 'run', 'failed')").run(old.id, at(5));
  assert.equal(queryRunTimings(c, store, { hasPhaseMarks: false }).total, 0);
  store.record('job.phase', '', { phase: 'merge' }, old.id, at(25));
  const { runs: [row] } = queryRunTimings(c, store, {});
  assert.equal(row.historyComplete, false);
  assert.equal(row.turnFailureCount, 1);
  assert.deepEqual(row.phaseDurationsMs, { unknown: min(25), merge: min(5) });
});

test('run timings ignore an earlier completion and never accrue active time for a legacy dismissal', t => {
  const { c, store, job } = fixture(t);
  const stale = job('4');
  store.save(stale);
  fs.writeFileSync(timingPath(stale), JSON.stringify(buildTimeReport({ ...stale, completedAt: at(15) }, [])));
  store.archiveJob(job('5', { state: 'dismissed', completedAt: null }));
  const journal = t.mock.method(store, 'timingEvents');
  const page = queryRunTimings(c, store, { state: 'finished', hasTiming: false });
  assert.deepEqual(page.runs.map(row => [row.jobId, row.elapsedMs, row.wallClock]), [['4', min(30), []], ['5', 0, []]]);
  assert.equal(journal.mock.callCount(), 1);
});

test('the sweep writes a partial report, completes it on a later pass, and comments once per completion', async t => {
  const f = fixture(t), job = f.job('1');
  f.store.save(job);
  const saved = JSON.stringify(f.store.job(job.id));
  f.setGitHub(true);
  await f.sweep();
  const partial = JSON.parse(readFileSync(timingPath(job), 'utf8'));
  assert.deepEqual(partial.errors, ['example/app#1: GitHub unavailable']);
  assert.equal(statSync(timingPath(job)).mode & 0o777, 0o600);
  assert.deepEqual([f.comments.length, f.failures(job.id)], [0, [1]], 'a partial report waits for a fuller one before its comment');

  f.setGitHub(false);
  await f.sweep();
  const reads = t.mock.method(fs, 'readFileSync');
  syncBuiltinESMExports();
  try {
    await f.sweep();
    assert.ok(!reads.mock.calls.some(c => c.arguments[0] === timingPath(job)), 'a settled completion needs no timing file read');
  } finally { reads.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(f.comments.length, 1, 'later passes post nothing more for the same completion');
  // The journal entry is what tells an open run page to read the report again.
  assert.equal(f.store.events(100, job.id).filter(event => event.kind === 'job.timing').length, 1, 'a written full report is journaled once');
  assert.deepEqual(f.comments[0], { projectId: 'p', ticketId: 'task-1', requestId: f.comments[0].requestId, body: [
    '**Time report**', '', '| Bucket | Time | Share |', '| --- | ---: | ---: |',
    '| Local tests | 3 min | 10% |', '| Agent: unmarked | 7 min | 23% |', '| Dispatch | 2 min | 7% |', '| Idle | 18 min | 60% |',
    '| **Total** | **30 min** | 100% |'].join('\n') });
  assert.match(f.comments[0].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  const detail = timingDetail(job)!;
  assert.deepEqual([detail.errors, !!detail.commentPostedAt, detail.rows.map(row => row.label)], [[], true, ['Local tests', 'Agent: unmarked', 'Dispatch', 'Idle']]);
  assert.equal(JSON.stringify(f.store.job(job.id)), saved, 'the sweep never writes the job');

  // A resumed run that completes again is a new completion: a fresh report and one more comment, under a new request ID.
  f.store.save({ ...job, completedAt: at(40) });
  await f.sweep();
  await f.sweep();
  assert.equal(f.comments.length, 2);
  assert.notEqual(f.comments[1].requestId, f.comments[0].requestId);
  assert.equal(JSON.parse(readFileSync(timingPath(job), 'utf8')).completedAt, at(40));
});

test('the sweep picks the newest completions, not the newest starts', async t => {
  const f = fixture(t);
  // The first job started before thirty others and completed after all of them.
  f.store.save(f.job('late', { taskId: null, completedAt: at(59) }));
  for (let n = 0; n < 30; n++) f.store.save(f.job(`quick-${n}`, { taskId: null, createdAt: at(1), completedAt: at(10) }));
  await f.sweep();
  assert.equal(readTiming(f.job('late'))?.completedAt, at(59));
});

test('a failing comment is journaled and tried at most three times per completion', async t => {
  const f = fixture(t), job = f.job('2');
  f.store.save(job);
  f.setTracker(true);
  for (let pass = 0; pass < 5; pass++) await f.sweep();
  assert.deepEqual(f.failures(job.id), [3, 2, 1]);
  assert.equal(new Set(f.requests).size, 1, 'every retry repeats the same comment request ID');
  assert.equal(JSON.parse(readFileSync(timingPath(job), 'utf8')).commentPostedAt, undefined, 'the report stands without its comment');
  f.setTracker(false);
  await f.sweep();
  assert.equal(f.comments.length, 0, 'a completion out of attempts is not retried');
});

test('runner phases fill gaps once and survive cleanup on a partial report retry', async t => {
  const f = fixture(t), job = f.job('phases', { workspaceCleanup: { path: f.dir, branch: 'work', head: 'abc' } });
  const root = join(f.dir, '.build', 'xenon-results');
  const receipt = (name: string, data: string, end: number) => {
    const path = join(root, 'run-' + name, 'run.json');
    fs.mkdirSync(join(root, 'run-' + name), { recursive: true });
    fs.writeFileSync(path, data);
    fs.utimesSync(path, new Date(at(end)), new Date(at(end)));
  };
  const phases = JSON.stringify({ lockWaitSeconds: 60, buildSeconds: 120, simulatorSeconds: 240 });
  receipt('good', phases, 18);
  receipt('stale', phases, -1);
  receipt('old-format', '{"action":"test-without-building"}', 24);
  receipt('partial', '{', 25);
  f.store.save(job);
  f.setGitHub(true);
  await f.sweep();
  fs.rmSync(root, { recursive: true });
  f.setGitHub(false);
  await f.sweep();
  const report = readTiming(job)!;
  assert.deepEqual(report.wallClock.filter(row => row.bucket.startsWith('local-')), [
    { bucket: 'local-test', ms: min(8) }, { bucket: 'local-build', ms: min(2) },
  ]);
  assert.deepEqual(report.activity.runner, { lockWaitMs: min(1), buildMs: min(2), simulatorMs: min(4) });
  assert.equal(report.activity.localTests.runs, 1, 'runner phases are supplementary evidence, not more commands');
});

test('settlement writes timing before cleanup even when the first reconciliation sees a settled run', async t => {
  const f = fixture(t), job = f.job('settle', { state: 'running', kind: 'discovery', taskId: null, completedAt: null, prUrls: [] });
  f.store.save(job);
  fs.writeFileSync(job.reportPath, JSON.stringify({ jobId: job.id, status: 'no-work', reason: 'Nothing new' }));
  const runs = projectRuns([v2Thread({ id: job.threadId, settledOverride: 'settled', latestRunCompletedAt: at(12) })]);
  await reconcile(f.c, f.store, f.runtime, f.tracker as unknown as Tracker, runs);
  const saved = f.store.job(job.id)!;
  assert.equal(saved.state, 'dismissed');
  assert.equal(readTiming(job)?.completedAt, saved.dismissedAt);
  assert.equal(timingDetail(saved)?.activity.localTests.runs, 1);
  assert.equal(saved.completedAt, null, 'cleanup still has to verify the completion report');
});

test('the sweep recovers dismissed history with evidence and skips unstarted dispatches', async t => {
  const f = fixture(t), job = f.job('merged', { state: 'dismissed', completedAt: null, dismissedAt: at(30) });
  const unseen = { ...job, id: 'unseen', reportPath: join(f.dir, 'unseen.json'), prUrls: [] };
  f.store.save(job);
  f.store.save(unseen);
  await f.sweep();
  assert.equal(timingDetail(job)?.completedAt, at(30));
  assert.equal(readTiming(unseen), undefined);
  assert.equal(f.store.job(job.id)?.completedAt, null);
});
