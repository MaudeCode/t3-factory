import { writeFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupNextWorkspace, cycle, reconcile, refreshInventory, refreshQuota } from '../src/scheduler.ts';
import type { RuntimeRun } from '../src/runtime.ts';
import { UNCONFIRMED_LAUNCH } from '../src/store.ts';
import { dispatchFixture, providerFailureFixture } from './dispatch-fixture.ts';
import { fixture } from './cleanup-fixture.ts';
import { projectRuns, v2Thread } from './v2-fixture.ts';

test('scheduler skips cleaned history but still settles, dismisses, stops late launches and cleans pending jobs', async t => {
  const f = fixture();
  t.after(() => f.close());
  const finished = { ...f.job(), workspaceCleanedAt: f.job().completedAt! };
  for (const id of ['absent', 'visible', 'settled']) f.store.save({ ...finished, id, threadId: id });
  f.store.save({ ...finished, id: 'late', threadId: 'late', state: 'dismissed', reason: UNCONFIRMED_LAUNCH });
  f.store.save({ ...f.job(), id: 'pending', thread: undefined });
  const locks = t.mock.method(f.store, 'exclusive'), reads = t.mock.method(f.store, 'job');
  const stop = t.mock.method(f.t3, 'stop', async () => {}), settle = t.mock.method(f.t3, 'settleRun', async (_run: RuntimeRun) => {});
  await reconcile(f.c, f.store, f.t3, f.kanvil, projectRuns([
    v2Thread({ id: 'visible' }), v2Thread({ id: 'settled', settledOverride: 'settled' }),
    v2Thread({ id: 'late', status: 'running', activeRunId: 'resumed' }),
  ]));
  assert.deepEqual(locks.mock.calls.flatMap(c => c.arguments[0]).sort(), ['job:late', 'job:pending', 'job:settled', 'job:visible']);
  assert.ok(!reads.mock.calls.some(c => c.arguments[0] === 'absent'));
  assert.deepEqual(settle.mock.calls.map(c => c.arguments[0].id), ['visible']);
  assert.deepEqual(stop.mock.calls.map(c => c.arguments[0]), ['late']);
  assert.equal(f.store.job('settled')?.state, 'dismissed');
  const visited = new Set<string>();
  assert.ok(await cleanupNextWorkspace(f.c, f.store, f.t3, f.kanvil, visited));
  assert.deepEqual([...visited], ['pending']);
});

test('queue and first-blocker admission skip unrelated history and recognize finished automation', async t => {
  const f = dispatchFixture(t);
  f.tasks[1].status = 'todo';
  const now = new Date().toISOString();
  f.threads.push(v2Thread({ id: 'owned', providerInstanceId: 'codex', latestUserMessageAt: now, updatedAt: now }));
  f.store.save({ id: 'old', projectId: 'FIX', kind: 'ticket', taskId: 'old', ticketKey: 'FIX-9', threadId: 'owned',
    messageId: 'initial', state: 'complete', createdAt: now, completedAt: now, lastPersonalActivity: null, reason: 'Finished', prUrls: [], reportPath: '/missing' });
  f.store.set('seenOwned:owned', now);
  const reads = t.mock.method(f.store, 'jobSummaries');
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  await refreshQuota(f.c, f.store, f.t3);
  assert.equal(f.store.get('lastPersonalActivity.codex.v3'), '1970-01-01T00:00:00.000Z');
  const result = await cycle(f.c, f.store, { manual: true, dryRun: true, chain: 'first', ticket: 'FIX-1', model: 'sol' }, { runtime: f.t3, tracker: f.kanvil });
  assert.deepEqual(result.wouldStart, ['FIX-2']);
  assert.equal(reads.mock.calls.filter(call => !call.arguments.length).length, 0, 'unfiltered job reads');
});

test('provider auth blocks automatic starts until recovery without answering pending input', async t => {
  const f = providerFailureFixture(t);
  f.fail(3);
  await f.tick();
  await f.run('auto', false);
  assert.equal(f.launches.length, 0);
  f.failedProvider.auth.status = 'authenticated';
  f.failedProvider.checkedAt = new Date().toISOString();
  f.threads[0] = v2Thread({ ...f.threads[0], pendingRuntimeRequest: { id: 'question', kind: 'user_input', createdAt: f.failedProvider.checkedAt } });
  await f.run('auto', false);
  assert.equal(f.dispatch.mock.callCount(), 0);
  assert.equal(f.launches.length, 1);
});

test('provider auth leaves another instance of the same driver eligible', async t => {
  const f = providerFailureFixture(t);
  f.fail(3);
  const other = { ...f.provider(), instanceId: 'second' };
  t.mock.method(f.t3, 'providers', async () => [f.failedProvider, other]);
  t.mock.method(f.t3, 'provider', async (id: string) => id === 'second' ? other : f.provider());
  const preset = f.c.models[0];
  f.c.models.push({ ...preset, id: 'backup', name: 'Backup', model: { ...preset.model, instanceId: 'second' } });
  writeFileSync(process.env.FORGE_CONFIG!, JSON.stringify(f.c));
  await f.run('auto', false);
  assert.deepEqual(f.launches.map(launch => (launch as { modelSelection: { instanceId: string } }).modelSelection.instanceId), ['second']);
});

test('quota refresh keeps the sign-in hold visible while the provider still offers allowance', async t => {
  const f = providerFailureFixture(t);
  f.fail(3);
  await f.run('auto', false);
  await refreshQuota(f.c, f.store, f.t3);
  const streams = JSON.parse(f.store.get('streams')!) as { driver: string; reason: string }[];
  assert.equal(streams.find(s => s.driver === 'codex')?.reason, 'provider-auth-expired');
});
