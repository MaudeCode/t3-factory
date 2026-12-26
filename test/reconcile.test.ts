import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { cycle, reconcile, refreshInventory } from '../src/scheduler.ts';
import { T3 } from '../src/t3/clients.ts';
import type { OverrideLimits } from '../src/config.ts';
import type { ReconcileEvidence } from '../src/store.ts';
import { projectRuns, v2Thread } from './v2-fixture.ts';
import { dispatchFixture, providerFailureFixture } from './dispatch-fixture.ts';

test('an answered wait gets turn-end grace and then a missing report without losing linked PRs', async t => {
  const f = dispatchFixture(t), now = Date.parse('2026-02-01T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const reportPath = join(f.dir, 'report.json'), linked = 'https://github.com/fixture/app/pull/7';
  const asked = new Date(now - 60_000), answered = new Date(now - 1000).toISOString();
  f.store.save({ id: 'job', kind: 'ticket', projectId: 'FIX', taskId: 'root', ticketKey: 'FIX-1', threadId: 'owned', messageId: 'initial',
    createdAt: asked.toISOString(), state: 'running', reason: 'Resumed', resumedAt: answered, lastPersonalActivity: null, reportPath, prUrls: [], completedAt: null });
  writeFileSync(reportPath, JSON.stringify({ jobId: 'job', status: 'awaiting-human', reason: 'Choose a layout', prUrls: [] }));
  utimesSync(reportPath, asked, asked);
  const runs = projectRuns([v2Thread({ id: 'owned', latestRunCompletedAt: new Date(now).toISOString(), pullRequests: [{ url: linked, source: 'created' }] })]);
  const check = async () => {
    await reconcile(f.c, f.store, f.t3, f.kanvil, runs, false, false);
    const job = f.store.job('job')!;
    return [job.state, !!job.reportMissing, job.prUrls];
  };
  const duringGrace = await check();
  t.mock.timers.tick(60_000);
  assert.deepEqual([duringGrace, await check()], [['running', false, [linked]], ['waiting', true, [linked]]]);
});

type Fixture = ReturnType<typeof dispatchFixture>;
const none: ReconcileEvidence = { threads: [], refs: [], openPR: false };
// Earlier work that holds FIX-1 back, and work that holds it for another reason.
const leftovers: Record<string, (f: Fixture) => void> = {
  thread: f => { f.threads.push(v2Thread({ id: 'earlier', projectId: 'FIX', title: 'FIX-1 earlier attempt', status: 'completed' })); },
  branch: f => {
    const git = (...args: string[]) => execFileSync('git', ['-C', f.c.projects[0].repoPath, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args]);
    git('commit', '-q', '--allow-empty', '-m', 'base'); git('branch', 'feat/FIX-1-earlier');
  },
  pr: f => { writeFileSync(join(f.dir, 'prs'), JSON.stringify([{ title: 'FIX-1: earlier work', headRefName: 'feat/elsewhere' }])); },
  // A finished run's PR that GitHub cannot confirm merged.
  unverified: f => { f.store.save({ id: 'finished', kind: 'ticket', projectId: 'FIX', taskId: 'root', ticketKey: 'FIX-1', threadId: 'finished-thread', messageId: 'm', createdAt: '2026-01-01T00:00:00Z', completedAt: '2026-01-02T00:00:00Z', state: 'complete', reason: 'Merged', lastPersonalActivity: null, reportPath: join(f.dir, 'finished.json'), prUrls: ['https://github.com/fixture/FIX/pull/7'], command: { workspaceStrategy: { type: 'worktree', branch: 'feat/FIX-1-factory-finished' } } }); },
  difficulty: f => { f.tasks[0].labels = [{ name: 'sf' }]; },
};
const expected: Record<string, { code: string; reason: RegExp; conflict?: 'artifacts'; evidence?: ReconcileEvidence }> = {
  thread: { code: 'existing-thread', reason: /^Existing T3 thread or branch references this ticket$/, conflict: 'artifacts', evidence: { ...none, threads: ['earlier'] } },
  branch: { code: 'existing-branch', reason: /^Existing Git branch references this ticket$/, conflict: 'artifacts', evidence: { ...none, refs: ['refs/heads/feat/FIX-1-earlier'] } },
  pr: { code: 'existing-pull-request', reason: /^Existing open PR references this ticket$/, conflict: 'artifacts', evidence: { ...none, openPR: true } },
  unverified: { code: 'work-unverified', reason: /^Previous work could not be verified/, conflict: 'artifacts', evidence: none },
  difficulty: { code: 'difficulty-missing', reason: /needs a native difficulty/ },
};
for (const [name, arrange] of Object.entries(leftovers)) test(`a ticket held back by ${name} ${expected[name].conflict ? 'carries the artifacts code and its evidence' : 'carries no conflict code'} into the queue`, async t => {
  const f = dispatchFixture(t);
  arrange(f);
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  const row = JSON.parse(f.store.get('upNext')!).held.find((h: { key: string }) => h.key === 'FIX-1');
  assert.match(row.reason, expected[name].reason);
  assert.deepEqual([row.code, row.conflict, row.evidence], [expected[name].code, expected[name].conflict, expected[name].evidence]);
});

const reconcileRun = (f: Fixture, overrideLimits: OverrideLimits = []) =>
  cycle(f.c, f.store, { manual: true, model: 'auto', reconcile: 'FIX-1', overrideLimits }, { runtime: f.t3, tracker: f.kanvil });

test('a named start refused for its ticket status can launch a diagnostic reconcile', async t => {
  const f = dispatchFixture(t);
  f.tasks[0].status = 'in_progress';
  f.c.concurrency.codex = 0;
  writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  const refusal = 'Ticket is in_progress; it must be in todo';
  const result = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', model: 'sol' }, { runtime: f.t3, tracker: f.kanvil });
  assert.deepEqual(result.skipped, [{ key: 'FIX-1', id: 'root', code: 'ticket-status', reason: refusal }]);
  assert.equal((await reconcileRun(f)).reason, 'dispatched');
  const [launch] = f.launches as { initialMessage: { text: string } }[];
  assert.ok(launch.initialMessage.text.includes(refusal));
  assert.match(launch.initialMessage.text, /Investigate why Forge refused to start FIX-1/);
});

test('a reconcile run starts for a ticket held back by earlier work, in its own thread and chore branch', async t => {
  const f = dispatchFixture(t);
  leftovers.thread(f);
  assert.equal((await reconcileRun(f)).reason, 'dispatched');
  const [launch] = f.launches as { title: string; workspaceStrategy: { branch: string } }[], [job] = f.store.jobs();
  assert.equal(launch.title, 'Forge reconcile: FIX-1');
  assert.match(launch.workspaceStrategy.branch, /^chore\/factory-reconcile-[0-9a-f]{8}$/);
  assert.deepEqual([job.kind, job.taskId, job.ticketKey, job.reconcile?.threads], ['reconcile', 'root', 'FIX-1', ['earlier']]);
  assert.deepEqual(job.labels, ['sf', 'med'], 'the run keeps the ticket labels that decide its prompt guards and label slots');
});

// A reconcile frees a ticket from an abandoned session by archiving its thread: T3 lists archived threads apart,
// and the queue reads only the active ones. Settling alone leaves the thread referencing the ticket.
for (const archived of [true, false]) test(`${archived ? 'an archived' : 'a settled'} thread that names the ticket ${archived ? 'no longer holds it back' : 'still holds it back'}`, async t => {
  const f = dispatchFixture(t), t3 = new T3(f.c.runtime);
  const thread = v2Thread({ id: 'earlier', projectId: 'FIX', title: 'FIX-1 earlier attempt', status: 'completed', settledOverride: 'settled', branch: null, worktreePath: null, ...archived ? { archivedAt: '2026-01-02T00:00:00.000Z' } : {} });
  t.mock.method(t3, 'request', async (route: string) => {
    assert.equal(route, '/api/orchestration/shell');
    return { threads: archived ? [] : [thread], archivedThreads: archived ? [thread] : [], projects: [{ id: 'FIX', title: 'FIX', workspaceRoot: f.c.projects[0].repoPath }] };
  });
  await refreshInventory(f.c, f.store, t3, f.kanvil);
  const queue = JSON.parse(f.store.get('upNext')!);
  assert.deepEqual([queue.tickets.map((row: { key: string }) => row.key), queue.held.map((row: { key: string }) => row.key)], archived ? [['FIX-1'], []] : [[], ['FIX-1']]);
});

// The owner starts every reconcile by hand, so it waits on no limit, whatever overrides the request named.
test('a reconcile starts at once past a full label slot and a provider set to Off', async t => {
  const f = dispatchFixture(t);
  leftovers.thread(f);
  f.c.projects[0].labelLimits = { med: 0 }; f.c.concurrency.codex = 0; writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  assert.equal((await reconcileRun(f)).reason, 'dispatched');
});

// Each refusal leaves nothing launched and nothing queued: a held reconcile never becomes a queued run, because the
// queue would pick whichever other ticket is ready.
const refusals: Record<string, { arrange: (f: Fixture, t: TestContext) => Promise<unknown> | void; reason: string; message?: RegExp }> = {
  'a ticket nothing holds back': { arrange: () => {}, reason: 'reconcile-not-needed' },
  'a second request while one is open': { arrange: async f => { leftovers.thread(f); assert.equal((await reconcileRun(f)).reason, 'dispatched'); f.launches.length = 0; }, reason: 'reconcile-running' },
  'an exhausted allowance': { arrange: (f, t) => {
    leftovers.thread(f);
    t.mock.method(f.t3, 'provider', async () => { const p = f.provider(); p.usageLimits.windows[0].usedPercent = 100; return p; });
  }, reason: 'no-ready-model', message: /quota-exhausted/ },
};
for (const [name, refusal] of Object.entries(refusals)) test(`a reconcile request is refused for ${name}`, async t => {
  const f = dispatchFixture(t);
  await refusal.arrange(f, t);
  const result = await reconcileRun(f) as { reason: string; message?: string };
  assert.equal(result.reason, refusal.reason);
  if (refusal.message) assert.match(result.message ?? '', refusal.message);
  assert.equal(f.launches.length, 0);
  assert.deepEqual(f.store.plans(), []);
});

test('provider auth groups failed turns immediately and keeps error details private', async t => {
  const f = providerFailureFixture(t);
  f.failedProvider.auth.status = 'unknown';
  f.fail(3, 'HTTP 401: OAuth token expired (private-data)');
  f.fail(4, '403 Forbidden');
  for (const thread of f.threads) thread.latestRunCompletedAt = new Date().toISOString();
  await f.tick();
  await f.tick();
  const events = f.store.events(10, undefined, 'provider.auth_expired');
  assert.deepEqual(events.map(e => [e.data.providerDriver, e.data.instanceId, e.data.jobs]), [['codex', 'codex', ['FIX-3', 'FIX-4']]]);
  assert.doesNotMatch(JSON.stringify(events), /private-data/);
  for (const job of f.store.jobs()) {
    assert.equal(job.state, 'waiting');
    assert.match(job.reason, /sign in/i);
  }
});

test('provider auth resumes only the failed thread once after confirmed recovery', async t => {
  const f = providerFailureFixture(t);
  const job = f.fail(3);
  const question = f.fail(4), held = f.fail(5);
  await f.tick();
  f.failedProvider.auth.status = 'unknown';
  await f.tick();
  assert.equal(f.dispatch.mock.callCount(), 0);
  writeFileSync(question.reportPath, JSON.stringify({ jobId: question.id, status: 'awaiting-human', reason: 'Confirm merge?', prUrls: [] }));
  f.tasks.find(task => task.id === held.taskId)!.holdReason = 'Owner paused';
  f.failedProvider.auth.status = 'authenticated';
  f.failedProvider.checkedAt = new Date().toISOString();
  await f.tick();
  await f.tick();
  assert.deepEqual(f.dispatch.mock.calls.map(call => {
    const command = call.arguments[0] as { type: string; threadId: string; messageId: string };
    return [command.type, command.threadId, f.store.job(job.id)?.automationMessageIds?.includes(command.messageId)];
  }), [['message.dispatch', job.threadId, true]]);
  assert.equal(f.store.job(question.id)?.reason, 'Confirm merge?');
  assert.equal(f.store.job(job.id)?.thread?.branch, 'feat/example');
  assert.equal(f.launches.length, 0);
});

test('provider auth ignores ordinary simultaneous failures and stale healthy snapshots', async t => {
  const f = providerFailureFixture(t);
  f.failedProvider.auth.status = 'authenticated';
  f.fail(3, 'connection closed'); f.fail(4, 'provider overloaded');
  await f.tick();
  assert.equal(f.store.events(10, undefined, 'provider.auth_expired').length, 0);
  f.fail(5, 'Login required');
  await f.tick();
  await f.tick();
  assert.equal(f.store.events(10, undefined, 'provider.auth_expired').length, 1);
  assert.equal(f.dispatch.mock.callCount(), 0);
});

test('a failed settlement milestone with a signed-out provider pauses before the generic wait', async t => {
  const f = providerFailureFixture(t), job = f.fail(3);
  f.threads[0].status = 'idle';
  f.store.record('thread.run_settled', 'Failed', { milestoneId: 'settled', runId: 'turn-3', outcome: 'failed' }, job.id);
  await f.tick();
  assert.match(f.store.job(job.id)!.reason, /sign in/i);
});

test('an uncertain auth resume is visible and never replayed', async t => {
  const f = providerFailureFixture(t), job = f.fail(3);
  await f.tick();
  f.failedProvider.auth.status = 'authenticated';
  f.failedProvider.checkedAt = new Date().toISOString();
  f.dispatch.mock.mockImplementation(async () => { throw new Error('Connection closed'); });
  await f.tick();
  await f.tick();
  assert.equal(f.dispatch.mock.callCount(), 1);
  assert.match(f.store.job(job.id)!.reason, /not confirmed/i);
});

test('auth recovery rechecks a failed turn when sign-out arrives after the missing-report wait', async t => {
  const f = providerFailureFixture(t), job = f.fail(3);
  f.failedProvider.auth.status = 'unknown';
  await f.tick();
  assert.equal(f.store.job(job.id)?.reportMissing, true);
  f.failedProvider.auth.status = 'unauthenticated';
  await f.tick();
  assert.deepEqual(f.store.events(10, undefined, 'provider.auth_expired').map(e => e.data.jobs), [['FIX-3']]);
  f.failedProvider.auth.status = 'authenticated';
  await f.tick();
  assert.equal(f.dispatch.mock.callCount(), 1);
});

for (const [change, replacement] of [
  ['branch', { branch: 'feat/unrelated' }],
  ['worktree', { worktreePath: '/different' }],
  ['assignment', {}],
] as const) test(`auth recovery refuses a different ${change} even after the display snapshot updates`, async t => {
  const f = providerFailureFixture(t), job = f.fail(3);
  f.store.save({ ...job, branch: change === 'assignment' ? 'feat/assigned' : 'feat/example' });
  f.threads[0].worktreePath = '/original';
  await f.tick();
  assert.match(f.store.job(job.id)!.reason, /sign in/i);
  f.threads[0] = v2Thread({ ...f.threads[0], ...replacement });
  await f.tick();
  f.failedProvider.auth.status = 'authenticated';
  await f.tick();
  assert.equal(f.dispatch.mock.callCount(), 0);
});
