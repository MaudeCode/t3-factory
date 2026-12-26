import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { T3 } from '../src/t3/clients.ts';
import { Store, type Job } from '../src/store.ts';
import { collectHosted, collectTimeline, type HostedInterval } from '../src/timeline.ts';
import type { PrTimeline } from '../src/github-client.ts';
import { createTempDir, createTestConfig, onCleanup } from './test-env.ts';
import { v2Thread } from './v2-fixture.ts';

// Synthetic T3 turn items and journal events. No live T3, threads or jobs.
const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 10, minute)).toISOString();
const item = (threadId: string, id: string, type: string, start: number, end: number | null, extra: Record<string, unknown> = {}) => ({
  id, threadId, type, runId: `${threadId}-turn`, ordinal: start, status: end === null ? 'running' : 'completed',
  startedAt: at(start), completedAt: end === null ? null : at(end), updatedAt: at(end ?? start), ...extra,
});
const command = (threadId: string, id: string, input: string, start: number, end: number | null) =>
  item(threadId, id, 'command_execution', start, end, { input, exitCode: end === null ? undefined : 0, output: 'omitted' });

function fixture(t: test.TestContext) {
  const dir = createTempDir(t);
  const store = new Store(join(dir, 'state'));
  onCleanup(t, () => store.close());
  const credentialFile = join(dir, 'credential.json');
  writeFileSync(credentialFile, JSON.stringify({ token: 'fixture-token' }));
  const t3 = new T3({ url: 'http://t3.invalid', credentialFile });
  const lineage = (parentThreadId: string) => ({ rootThreadId: 'job', parentThreadId, relationshipToParent: 'subagent' });
  const threads = [v2Thread({ id: 'job' }), v2Thread({ id: 'child', lineage: lineage('job') }), v2Thread({ id: 'other' })];
  const archived = [v2Thread({ id: 'grandchild', lineage: lineage('child'), archivedAt: at(50) })];
  // The job thread's recent window holds its last turn; the older page behind the cursor holds the first.
  const bounded: Record<string, { items: unknown[]; cursor: string | null }> = {
    job: { cursor: 'older', items: [
      item('job', 'u2', 'user_message', 30, 30, { runId: 'job-turn-2', text: 'Continue', messageId: 'm2' }),
      { ...command('job', 'ci', 'cd /repo && gh pr checks 12', 32, 34), runId: 'job-turn-2' },
      { ...item('job', 'mcp', 'dynamic_tool', 35, 36, { toolName: 'get_ticket', toolSource: { key: 'mcp:kanvil' } }), runId: 'job-turn-2' },
      { ...command('job', 'unstarted', 'npm test', 0, null), startedAt: null, runId: 'job-turn-2' },
      { ...command('job', 'open', 'npx tsc --noEmit', 55, null), runId: 'job-turn-2' },
      item('job', 'a2', 'assistant_message', 40, 41, { runId: 'job-turn-2', text: 'Done', messageId: 'm3' }),
    ] },
    child: { cursor: null, items: [command('child', 'build', 'npm run build', 12, 14), command('child', 'custom', 'make verify', 15, 16)] },
    grandchild: { cursor: null, items: [command('grandchild', 'log', 'git log --oneline', 17, 18)] },
    other: { cursor: null, items: [command('other', 'unrelated', 'npm test', 12, 13)] },
  };
  const older = [
    item('job', 'u1', 'user_message', 1, 1, { text: 'Start', messageId: 'm1' }),
    command('job', 'early', 'npm test', 0, 2),
    command('job', 'test', 'npm test -- --test-name-pattern=timeline', 3, 5),
    command('job', 'status', 'git status', 6, 7),
    command('job', 'other-cmd', 'ls -la', 7, 8),
    item('job', 'a1', 'assistant_message', 9, 10, { text: 'Working', messageId: 'm0' }),
  ];
  const routes: string[] = [];
  t.mock.method(t3, 'request', async (route: string) => {
    routes.push(route);
    if (route.startsWith('/api/orchestration/shell')) return { threads, archivedThreads: archived, projects: [] };
    const recent = route.match(/^\/api\/orchestration\/threads\/([^/]+)\/bounded$/);
    if (recent) { const page = bounded[recent[1]]; return { historyCursor: page.cursor, hasMoreHistory: page.cursor !== null, projection: { turnItems: page.items } }; }
    if (route === '/api/orchestration/threads/job/history?cursor=older&view=activity') return { items: older.map(entry => ({ sourceThreadId: 'job', item: entry })), nextCursor: null, hasMoreHistory: false };
    throw new Error(`Unexpected T3 route ${route}`);
  });
  const job = { id: 'job-1', threadId: 'job', createdAt: at(1), completedAt: at(60) } as Job;
  store.record('thread.needs_input', 'asks', { requestId: 'q1', threadId: 'job' }, job.id, at(20));
  store.record('thread.needs_input', 'asks again', { requestId: 'q1', threadId: 'job' }, job.id, at(21));
  store.record('thread.input_resolved', 'answered', { requestId: 'q1', threadId: 'job' }, job.id, at(25));
  store.record('thread.needs_input', 'never answered', { requestId: 'q2', threadId: 'job' }, job.id, at(58));
  store.record('job.phase', 'implement', { phase: 'implement' }, job.id, at(3));
  store.record('job.phase', 'merge', { phase: 'merge' }, job.id, at(31));
  store.record('thread.needs_input', 'another run', { requestId: 'q3', threadId: 'other' }, 'job-2', at(10));
  return { t3, store, job, routes, recent: bounded.job.items, older };
}

test('collectTimeline reads every interval of the job thread and its subagents, tagged and clipped', async t => {
  const f = fixture(t);
  const intervals = await collectTimeline(f.t3, f.store, f.job, { test: ['^make verify$'], build: ['^npm test -- --test-name-pattern'] });
  const row = (i: { kind: string; start: string; end: string; label?: string; phase: string; threadId: string }) =>
    [i.threadId, i.kind, i.start.slice(11, 19), i.end.slice(11, 19), i.label ?? '', i.phase];
  assert.deepEqual(intervals.map(row), [
    ['job', 'agent', '10:01:00', '10:10:00', '', 'unmarked'],
    ['job', 'local-test', '10:01:00', '10:02:00', 'npm test', 'unmarked'],
    ['job', 'local-build', '10:03:00', '10:05:00', 'npm test -- --test-name-pattern=timeline', 'implement'],
    ['job', 'git', '10:06:00', '10:07:00', 'git status', 'implement'],
    ['job', 'command', '10:07:00', '10:08:00', 'ls -la', 'implement'],
    ['child', 'agent', '10:12:00', '10:16:00', '', 'implement'],
    ['child', 'local-build', '10:12:00', '10:14:00', 'npm run build', 'implement'],
    ['child', 'local-test', '10:15:00', '10:16:00', 'make verify', 'implement'],
    ['grandchild', 'agent', '10:17:00', '10:18:00', '', 'implement'],
    ['grandchild', 'git', '10:17:00', '10:18:00', 'git log --oneline', 'implement'],
    ['job', 'awaiting-human', '10:20:00', '10:25:00', '', 'implement'],
    ['job', 'agent', '10:30:00', '11:00:00', '', 'implement'],
    ['job', 'github-cli', '10:32:00', '10:34:00', 'cd /repo && gh pr checks 12', 'merge'],
    ['job', 'tool', '10:35:00', '10:36:00', 'kanvil', 'merge'],
    ['job', 'local-build', '10:55:00', '11:00:00', 'npx tsc --noEmit', 'merge'],
    ['job', 'awaiting-human', '10:58:00', '11:00:00', '', 'merge'],
  ]);
  assert.ok(!f.routes.some(route => route.includes('/other/')), 'threads outside the job are not read');
});

test('package scripts follow project overrides before built-in test and build rules', async t => {
  const { t3, store, job, recent } = fixture(t);
  const scripts = ['pnpm test', 'pnpm run test', 'pnpm test:focus', 'pnpm test:phone', 'pnpm test:failed', 'pnpm test:fast',
    'yarn test', 'yarn run test:unit-js', 'pnpm build', 'pnpm run build:ios', 'yarn run build', 'yarn build:web',
    'pnpm install', 'yarn testing', 'npm build', 'pnpm test:custom', 'yarn build:verify'];
  recent.push(...scripts.map((input, i) => command('job', input, input, 35 + i, 36 + i)));
  const intervals = await collectTimeline(t3, store, job, { test: ['^yarn build:verify$'], build: ['^pnpm test:custom$'] });
  assert.deepEqual(intervals.filter(i => scripts.includes(i.label!)).map(i => i.kind), [
    ...Array(8).fill('local-test'), ...Array(4).fill('local-build'), 'command', 'command', 'local-build', 'local-build', 'local-test',
  ]);
});

test('background completions join the originating command across pages and preserve the real exit', async t => {
  const { t3, store, job, recent, older } = fixture(t);
  older.push(command('job', 'async', 'npm test -- async', 11, 12), command('job', 'compile', 'swift build', 13, 14));
  recent.push(
    item('job', 'fail', 'notification', 29, 29, { runId: 'resume', sourceRunId: 'job-turn', source: { kind: 'background_command', commandCount: 1 },
      outcome: 'failed', summary: 'Command "npm test -- async" failed (exit 2)', detail: 'npm test -- async' }),
    item('job', 'built', 'notification', 33, 33, { runId: 'resume', source: { kind: 'command' }, outcome: 'completed', summary: 'Command "swift build" finished' }),
    item('job', 'wrong', 'notification', 45, 45, { sourceRunId: 'different', source: { kind: 'command' }, outcome: 'completed', detail: 'npm test' }),
  );
  const intervals = await collectTimeline(t3, store, job);
  assert.deepEqual(intervals.filter(i => ['npm test', 'npm test -- async', 'swift build'].includes(i.label!))
    .map(i => [i.label, i.start, i.end, i.exitCode]), [
    ['npm test', at(1), at(2), 0], ['npm test -- async', at(11), at(29), 2], ['swift build', at(13), at(33), 0],
  ]);
});

test('timeline pagination stops before revisiting a history cursor', async t => {
  const { t3, store, job } = fixture(t);
  const reads: (string | undefined)[] = [];
  t.mock.method(t3, 'readConversation', async (thread: string, cursor?: string) => {
    if (thread === job.threadId) reads.push(cursor);
    // End even on a broken reader so the failure reports the extra request.
    const next = thread === job.threadId && ['a', 'b', 'a'][reads.length - 1];
    return { items: [], cursor: next || undefined, more: !!next };
  });
  await collectTimeline(t3, store, job);
  assert.deepEqual(reads, [undefined, 'a', 'b']);
});

test('project timing patterns must be valid regular expressions', () => {
  const config = (timing: unknown) => createTestConfig('/unused', '/unused', { projects: [{ timing }] });
  assert.deepEqual(config({ test: ['^make check$'] }).projects[0].timing, { test: ['^make check$'] });
  assert.throws(() => config({ build: ['npm run (build'] }), /Invalid regular expression/);
});

// Synthetic GitHub PR timelines: PR 7 is the job's own with two heads, PR 9 the one that superseded it.
function hosted(failing?: number) {
  const run = (name: string, start: number | null, end: number | null, conclusion: string | null = 'SUCCESS') => ({ name, startedAt: start === null ? null : at(start), completedAt: end === null ? null : at(end), conclusion });
  const suite = (created: number, app: string, ...runs: ReturnType<typeof run>[]) => ({ createdAt: at(created), app, runs });
  const said = (author: string, minute: number, body: string) => ({ author, createdAt: at(minute), body });
  const prs: Record<number, PrTimeline> = {
    7: {
      timelineItems: [],
      commits: [
        { oid: 'aaaa', committedDate: at(0), statuses: [{ context: 'Review Gate', state: 'SUCCESS', createdAt: at(25) }], suites: [
          suite(0, 'github-actions', run('Lint', 0, 3)),
          suite(10, 'github-actions', run('CI', 12, 20, 'FAILURE'), run('Review Gate', 10, 11)),
          suite(10, 'coderabbitai', run('CodeRabbit', 10, 19)),
        ] },
        { oid: 'bbbb', committedDate: at(29), statuses: [], suites: [suite(30, 'github-actions', run('CI', 30, 40))] },
        { oid: 'dddd', committedDate: at(43), statuses: [], suites: [suite(44, 'claude')] },
      ],
      comments: [
        said('reviewer', 13, '@codex review'), said('reviewer', 14, '@coderabbitai review'),
        // Codex's running summary, its security receipt and its setup notice are not code review answers; its review receipt is.
        said('chatgpt-codex-connector', 14, '<!-- codex-pull-request-review-summary --> <!-- codex-review-state:v1 {} --> Running'),
        said('chatgpt-codex-connector', 15, '<!-- codex-review-receipt:v1 --> ### Codex Security Review: no security issues were found.'),
        said('chatgpt-codex-connector', 16, 'To use Codex here, create an environment for this repo.'),
        said('chatgpt-codex-connector', 18, '<!-- codex-review-receipt:v1 --> Codex Review: Didn\'t find any major issues.'),
        said('reviewer', 31, '@codex review'), said('reviewer', 32, '@coderabbitai review'),
        said('chatgpt-codex-connector', 33, 'You have reached your Codex usage limits for code reviews.'),
        said('reviewer', 45, '@codex review'),
      ],
      reviews: [],
      // A clean Codex review answers with a PR-body thumbs-up alone.
      reactions: [{ author: 'chatgpt-codex-connector', createdAt: at(47) }],
    },
    9: {
      timelineItems: [{ __typename: 'MergedEvent', createdAt: at(89) }],
      // CodeRabbit's walkthrough comment is not its answer; its check finishing at 75 is, four minutes after the deadline.
      commits: [{ oid: 'cccc', committedDate: at(49), statuses: [], suites: [suite(50, 'github-actions', run('CI', 55, 95)), suite(61, 'coderabbitai', run('CodeRabbit', 61, 75))] }],
      comments: [said('reviewer', 60, '@codex review'), said('reviewer', 61, '@coderabbitai review'), said('coderabbitai', 62, 'Walkthrough: one file changed.')],
      reactions: [],
      reviews: [
        { author: 'chatgpt-codex-connector', submittedAt: at(65), body: 'Older head', commit: { oid: 'zzzz' } },
        { author: 'chatgpt-codex-connector', submittedAt: at(70), body: 'Looks good', commit: { oid: 'cccc' } },
      ],
    },
  };
  const calls: string[] = [];
  const github = { prTimeline: async (repository: string, number: number) => { calls.push(`${repository}#${number}`); if (number === failing) throw new Error('GitHub read returned HTTP 502'); return prs[number]; } };
  const job = { id: 'job-1', threadId: 'job', createdAt: at(1), completedAt: at(90), prUrls: ['https://github.com/fixture/repo/pull/7'] } as Job;
  const report = { prUrls: ['https://github.com/fixture/repo/pull/7'], supersededBy: 'https://github.com/Fixture/Repo/pull/9' };
  return { collect: () => collectHosted(github, job, report), calls, prs };
}
const hostedRow = (i: HostedInterval) => [i.kind, i.label, i.sha, i.start.slice(11, 16), i.end.slice(11, 16), i.conclusion ?? i.outcome ?? ''];

test('collectHosted times each check run and its queue on every head, leaving review checks to review', async () => {
  const f = hosted(), { intervals, errors } = await f.collect();
  assert.deepEqual(intervals.filter(i => i.kind !== 'hosted-review').map(hostedRow), [
    ['hosted-ci', 'Lint', 'aaaa', '10:01', '10:03', 'SUCCESS'],
    ['hosted-ci-queue', 'CI', 'aaaa', '10:10', '10:12', ''],
    ['hosted-ci', 'CI', 'aaaa', '10:12', '10:20', 'FAILURE'],
    ['hosted-ci', 'CI', 'bbbb', '10:30', '10:40', 'SUCCESS'],
    ['hosted-ci-queue', 'CI', 'cccc', '10:50', '10:55', ''],
    ['hosted-ci', 'CI', 'cccc', '10:55', '11:30', 'SUCCESS'],
  ]);
  assert.deepEqual(errors, []);
  assert.deepEqual(f.calls, ['fixture/repo#7', 'fixture/repo#9'], 'each PR is read once');
});

test('collectHosted keeps merge queue attempts separate and uses the head at each enqueue', async () => {
  const { prs, collect } = hosted();
  prs[7].timelineItems = [
    { __typename: 'AddedToMergeQueueEvent', createdAt: at(0) },
    { __typename: 'RemovedFromMergeQueueEvent', createdAt: at(31), reason: 'Checks failed' },
    { __typename: 'AddedToMergeQueueEvent', createdAt: at(42) },
    { __typename: 'MergedEvent', createdAt: at(52) },
  ];
  const { intervals } = await collect();
  assert.deepEqual(intervals.filter(i => i.kind === 'merge-queue').map(hostedRow), [
    ['merge-queue', 'Merge queue', 'aaaa', '10:01', '10:31', 'Checks failed'],
    ['merge-queue', 'Merge queue', 'bbbb', '10:42', '10:52', 'MERGED'],
  ]);
});

test('collectHosted clips a still queued PR independently of another PR that merged', async () => {
  const { prs, collect } = hosted();
  prs[7].timelineItems = [{ __typename: 'AddedToMergeQueueEvent', createdAt: at(60) }];
  prs[9].timelineItems.unshift({ __typename: 'AddedToMergeQueueEvent', createdAt: at(48) });
  const { intervals } = await collect();
  assert.deepEqual(intervals.filter(i => i.kind === 'merge-queue').map(hostedRow), [
    ['merge-queue', 'Merge queue', 'unknown', '10:48', '11:29', 'MERGED'],
    ['merge-queue', 'Merge queue', 'dddd', '11:00', '11:30', ''],
  ]);
});

test('collectHosted spans each review request on its head to its answer before the ten-minute deadline, or to the deadline', async () => {
  const { intervals } = await hosted().collect();
  assert.deepEqual(intervals.filter(i => i.kind === 'hosted-review').map(hostedRow), [
    ['hosted-review', 'codex', 'aaaa', '10:13', '10:18', 'completed'],
    ['hosted-review', 'coderabbitai', 'aaaa', '10:14', '10:19', 'completed'],
    ['hosted-review', 'codex', 'bbbb', '10:31', '10:33', 'rate-limited'],
    ['hosted-review', 'coderabbitai', 'bbbb', '10:32', '10:42', 'timed-out'],
    ['hosted-review', 'codex', 'dddd', '10:45', '10:47', 'completed'],
    ['hosted-review', 'codex', 'cccc', '11:00', '11:10', 'completed'],
    ['hosted-review', 'coderabbitai', 'cccc', '11:01', '11:11', 'timed-out'],
  ]);
});

test('collectHosted keeps what it gathered and reports a failed PR read without throwing', async () => {
  const { intervals, errors } = await hosted(9).collect();
  assert.deepEqual([...new Set(intervals.map(i => i.sha))], ['aaaa', 'bbbb', 'dddd']);
  assert.equal(errors.length, 1); assert.match(errors[0], /^fixture\/repo#9: .*HTTP 502/);
});
