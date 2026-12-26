import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { GitHub } from '../src/github-client.ts';
import { reconcile } from '../src/reconcile.ts';
import { Store } from '../src/store.ts';
import type { Tracker } from '../src/tracker.ts';
import { createTempDir, createTestConfig, onCleanup } from './test-env.ts';
import { mockT3, projectRuns, v2Thread } from './v2-fixture.ts';

function watch(t: TestContext) {
  const dir = createTempDir(t), c = createTestConfig(dir, dir), store = new Store(dir);
  onCleanup(t, () => store.close());
  const now = new Date().toISOString(), head = 'a'.repeat(40);
  const thread = v2Thread({ latestRunStartedAt: now, latestRunCompletedAt: now, updatedAt: now,
    pendingBackgroundTasks: [{ taskId: 'pull-request-watch:github.com/fixture/fix#7', kind: 'monitor' }],
    pullRequests: [{ url: 'https://github.com/fixture/fix/pull/7', source: 'created', watch: { headSha: head, passed: true } }] });
  store.save({ id: 'job', taskId: 'task', ticketKey: 'FIX-1', kind: 'ticket', projectId: 'FIX', threadId: thread.id, messageId: 'initial',
    state: 'running', reason: '', createdAt: now, reportPath: join(dir, 'report.json'), prUrls: [], lastPersonalActivity: null, command: null, completedAt: null });
  const messages: unknown[] = [];
  let fresh = thread;
  const runtime = mockT3({ shell: async () => ({ threads: [fresh] }), dispatch: async (command: unknown) => { messages.push(command); } });
  const run = { id: 'draft', runAttempt: 1, createdAt: now };
  const gate = { name: 'CI Gate', isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS', completedAt: now,
    checkSuite: { status: 'COMPLETED', workflowRun: run } };
  const contexts = { nodes: [gate], pageInfo: { hasNextPage: false, endCursor: null } };
  const pr = { state: 'OPEN', isDraft: false, headRefOid: head, timelineItems: { nodes: [{ createdAt: now }] },
    commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts } } }] } };
  const github = new GitHub(async () => 'fixture', async () => Response.json({ data: { repository: { pullRequest: pr } } }));
  onCleanup(t, () => github.close());
  async function observe(pending: boolean) {
    thread.pullRequests[0].watch = { headSha: head, passed: true, checksPending: pending };
    thread.pullRequests[0].snapshot = { isDraft: pr.isDraft };
    gate.status = gate.checkSuite.status = pending ? 'IN_PROGRESS' : 'COMPLETED';
    await reconcile(c, store, runtime, {} as Tracker, projectRuns([thread]), true, false, github);
  }
  return { pr, run, gate, messages, observe, thread, resume: () => { fresh = v2Thread({ ...thread, activeRunId: 'next', status: 'running' }); } };
}

test('a ready CI Gate wakes its waiting job once on the same head as a green draft', async t => {
  const { pr, run, messages, observe, thread } = watch(t);
  run.id = 'original';
  await observe(false);
  run.id = 'draft';
  pr.isDraft = true;
  await observe(false);
  pr.isDraft = false;
  run.id = 'ready';
  await observe(true);
  const before = messages.length;
  await observe(false);
  await observe(true);
  await observe(false);
  assert.equal(messages.length - before, 1, 'the ready gate must resume the job exactly once');
  assert.equal(before, 1, 'neither draft nor pending gates wake the job');
  assert.partialDeepStrictEqual(messages[1], { type: 'message.dispatch', threadId: thread.id, dispatchMode: { type: 'start_immediately' } });
});

test('a new attempt of a completed workflow owes another wake even with unchanged check names', async t => {
  const { run, messages, observe } = watch(t);
  await observe(false);
  run.runAttempt++;
  await observe(true);
  await observe(false);
  assert.equal(messages.length, 2);
});

test('a native wake during the gate read prevents a second turn', async t => {
  const { observe, resume, messages } = watch(t);
  resume();
  await observe(false);
  assert.deepEqual(messages, []);
});

test('a missed watch transition is recovered on maintenance without replaying the draft result', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { run, messages, observe, gate } = watch(t);
  run.createdAt = new Date(Date.now() - 60_000).toISOString();
  await observe(false);
  assert.deepEqual(messages, [], 'a check from before ready cannot wake the job');
  t.mock.timers.tick(60_000);
  run.createdAt = gate.completedAt = new Date().toISOString();
  run.id = 'ready';
  await observe(false);
  assert.equal(messages.length, 1, 'recover even without a checksPending transition');
});

test('a required failure blocks the notice even when CI Gate passed', async t => {
  const { pr, gate, messages, observe } = watch(t);
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes.push({ ...gate, name: 'required lint', conclusion: 'FAILURE' });
  await observe(false);
  assert.deepEqual(messages, []);
});

test('checks from a newer PR head cannot wake a watch on the previous commit', async t => {
  const { pr, messages, observe } = watch(t);
  pr.headRefOid = pr.commits.nodes[0].commit.oid = 'b'.repeat(40);
  await observe(false);
  assert.deepEqual(messages, []);
});
