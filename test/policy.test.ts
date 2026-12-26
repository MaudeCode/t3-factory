import { projectRuns, v2Thread } from './v2-fixture.ts';
import test from 'node:test';
import { queueOrder, branchKind } from '../src/policy.ts';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { reserveAt, evaluateQuotaWindow, quotaDecision, providerQuotaSnapshot, selectTicket, mentionsTicket, threadReferencesTicket, threadsReferencingTicket, subagentDescendants } from '../src/policy.ts';
import { commandWait, executing, providerExecuting, waiting, stalledMonitor, threadSchema } from '../src/t3/run.ts';

test('matching one ticket across many shell entries does not repeatedly compile its matcher', t => {
  const Native = globalThis.RegExp; let compiled = 0;
  globalThis.RegExp = new Proxy(Native, { construct(target, args) { if (String(args[0]).includes('PERF-953642')) compiled++; return Reflect.construct(target, args); } });
  t.after(() => { globalThis.RegExp = Native; });
  for (let i = 0; i < 1000; i++) assert.equal(mentionsTicket(`thread ${i}: fix/PERF-953642-work`, 'PERF-953642'), true);
  assert.equal(mentionsTicket('fix/PERF-9536420-other', 'PERF-953642'), false);
  assert.equal(compiled, 1, 'the shell inventory must reuse the ticket matcher');
});

test('matching many tickets against one thread does not repeatedly scan its full text', t => {
  const original = RegExp.prototype.test; let scans = 0;
  t.mock.method(RegExp.prototype, 'test', function(this: RegExp, value: string) { if (value.includes('fixture thread-index')) scans++; return original.call(this, value); });
  const thread = { ...projectRuns([v2Thread({ projectId: 'project', title: 'fixture thread-index APP-1 APP-2', branch: null })])[0] };
  for (let i = 0; i < 1000; i++) assert.equal(threadReferencesTicket(thread, 'project', i % 2 ? 'APP-1' : 'APP-2'), true);
  assert.ok(scans <= 1, `stable thread text must be indexed once rather than scanned per ticket; observed ${scans}`);
  thread.title = 'fixture thread-index APP-3';
  assert.equal(threadReferencesTicket(thread, 'project', 'APP-1'), false); assert.equal(threadReferencesTicket(thread, 'project', 'APP-3'), true);
});

test('indexed thread references preserve ticket boundaries, overlaps and mutable-input behavior', () => {
  const thread = { ...projectRuns([v2Thread({ projectId: 'project', branch: null })])[0] };
  for (const text of ['APP-1/APP-2', 'APP-1APP-2', 'APP-123A-4', 'APP-1-2', 'XAPP-1 APP-001 APP-10', 'πapp-1 APP-2A']) {
    thread.title = text;
    const frozen = Object.freeze({ ...thread }), snapshot = Object.freeze([frozen]);
    for (const key of ['APP-1', 'APP-2', 'APP-10', 'APP-001', '123A-4', '1-2', 'XAPP-1']) {
      const expected = mentionsTicket(`${text}\n`, key);
      assert.equal(threadReferencesTicket(thread, 'project', key), expected, `${text}: ${key}`);
      assert.equal(threadsReferencingTicket(snapshot, 'project', key).length, Number(expected), `snapshot ${text}: ${key}`);
    }
  }
  const mutable = [thread]; thread.title = 'APP-77';
  assert.equal(threadsReferencingTicket(mutable, 'project', 'APP-77').length, 1);
  thread.title = 'Unrelated'; assert.equal(threadsReferencingTicket(mutable, 'project', 'APP-77').length, 0);
  thread.branch = 'fix/APP-77'; assert.equal(threadsReferencingTicket(mutable, 'project', 'APP-77').length, 1);
});
import { Store, type Job } from '../src/store.ts';
import { configSchema } from '../src/config.ts';

const now = Date.parse('2026-09-06T01:00:00Z');
const quota = { maxAgeSeconds: 600, claude: { fiveHour: { reservePercent: 40, minRemainingPercent: 0 }, weekly: { reservePercent: 70, minRemainingPercent: 0 } } };
function snapshot(used = 10) { return { entries: [{ provider: 'claude', updatedAt: new Date(now).toISOString(), primary: { usedPercent: used, windowDurationMins: 300, resetsAt: new Date(now + 300 * 60_000).toISOString() }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: new Date(now + 10080 * 60_000).toISOString() } }] }; }
test('both reserves decay by time remaining, with boundaries clamped', () => {
  assert.equal(reserveAt(40, now + 150 * 60_000, 300 * 60_000, now), 20);
  assert.equal(reserveAt(70, now + 5040 * 60_000, 10080 * 60_000, now), 35);
  assert.equal(reserveAt(40, now, 300, now), 0);
  assert.equal(reserveAt(70, now - 1, 100, now), 0);
  assert.equal(reserveAt(40, now + 1000, 100, now), 40);
});
test('one quota window evaluation owns reset inference, reset bounds and the reserve floor', () => {
  const evaluate = (window: object, options = {}) => evaluateQuotaWindow({ usedPercent: 0, windowDurationMins: 300, ...window }, { name: 'Test', reservePercent: 40, minRemainingPercent: 10, now, ...options });
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  assert.deepEqual(evaluate({}), { remaining: 100, reserved: 40, resetsAt: '2026-09-06T06:00:00.000Z' }, 'an unused window starts its full duration now');
  assert.throws(() => evaluate({ usedPercent: 1 }), /Invalid or expired Test quota window/, 'a used window must report its reset');
  assert.equal(evaluate({ resetsAt: at(301) }).reserved, 40, 'one minute of clock skew is accepted');
  for (const minutes of [-1, 0, 301.01]) assert.throws(() => evaluate({ resetsAt: at(minutes) }), /Invalid or expired Test quota window/, `reset in ${minutes} minutes`);
  assert.throws(() => evaluate({}, { expectedMinutes: 10080 }), /Invalid or expired Test quota window/);
  for (const usedPercent of [-1, 101]) assert.throws(() => evaluate({ usedPercent }));
  assert.deepEqual(evaluate({ usedPercent: 25, resetsAt: at(150) }), { remaining: 75, reserved: 20, resetsAt: at(150) }, 'the decayed reserve applies while it is above the floor');
  assert.equal(evaluate({ usedPercent: 25, resetsAt: at(30) }).reserved, 10, 'the floor applies once the reserve decays below it');
});
test('quota rejects stale, expired, missing, ambiguous and invalid data', () => {
  assert.equal(quotaDecision(snapshot(), quota, now).allowed, true);
  assert.equal(quotaDecision(snapshot(60), quota, now).allowed, false);
  assert.throws(() => quotaDecision(snapshot(), quota, now + 601_000), /stale/);
  assert.throws(() => quotaDecision({ entries: [] }, quota, now));
  assert.throws(() => quotaDecision({ entries: [...snapshot().entries, ...snapshot().entries] }, quota, now));
  const expired = snapshot(); expired.entries[0].primary.resetsAt = new Date(now).toISOString();
  assert.throws(() => quotaDecision(expired, quota, now), /expired/);
  assert.throws(() => quotaDecision(snapshot(101), quota, now));
});
test('near-reset quota can dispatch below the original 40% reserve', () => {
  const s = snapshot(95); s.entries[0].primary.resetsAt = new Date(now + 10 * 60_000).toISOString();
  assert.equal(quotaDecision(s, quota, now).allowed, true);
});
test('each Claude window keeps its own minimum remaining allowance', () => {
  const none = { reservePercent: 0, minRemainingPercent: 0 };
  for (const name of ['fiveHour', 'weekly'] as const) {
    const claude = { fiveHour: none, weekly: none, [name]: { reservePercent: 0, minRemainingPercent: 90 } };
    assert.equal(quotaDecision(snapshot(), { maxAgeSeconds: 600, claude }, now).allowed, false, name);
  }
});
test('explicit zero-use inactive windows keep full reserves; absent windows never imply zero', () => {
  const windows = [{ id: 'five_hour', usedPercent: 0, windowDurationMins: 300 }, { id: 'seven_day', usedPercent: 0, windowDurationMins: 10080 }];
  const q = quotaDecision(providerQuotaSnapshot(new Date(now).toISOString(), windows), quota, now);
  assert.equal(q.allowed, true); assert.deepEqual(q.windows.map(w => w.reserved), [40, 70]);
  assert.throws(() => quotaDecision(providerQuotaSnapshot(new Date(now).toISOString(), []), quota, now));
});
test('Claude weekly-only accounts omit the five-hour constraint and retain weekly validation', () => {
  const weekly = { id: 'seven_day', usedPercent: 10, windowDurationMins: 10080, resetsAt: new Date(now + 10080 * 60_000).toISOString() };
  const evaluate = (windows: Parameters<typeof providerQuotaSnapshot>[1], checkedAt = new Date(now).toISOString()) => quotaDecision(providerQuotaSnapshot(checkedAt, windows), quota, now);
  assert.doesNotThrow(() => evaluate([weekly]), 'a fresh weekly-only account must have a usable quota decision');
  const result = evaluate([weekly]);
  assert.equal(result.allowed, true);
  assert.deepEqual(result.windows.map(w => [w.name, w.remaining, w.reserved]), [['weekly', 90, 70]]);
  assert.equal(evaluate([{ ...weekly, usedPercent: 40 }]).allowed, false);
  assert.equal(evaluate([{ ...weekly, usedPercent: 100 }]).allowed, false);
  assert.throws(() => evaluate([], new Date(now).toISOString()));
  assert.throws(() => evaluate([weekly], new Date(now - 601_000).toISOString()), /stale/);
  for (const invalid of [{ usedPercent: 101 }, { windowDurationMins: 300 }, { resetsAt: new Date(now).toISOString() }, { resetsAt: undefined }]) {
    assert.throws(() => evaluate([{ ...weekly, ...invalid }]));
  }
  const five = { id: 'five_hour', usedPercent: 90, windowDurationMins: 300, resetsAt: new Date(now + 300 * 60_000).toISOString() };
  assert.equal(evaluate([weekly, five]).allowed, false, 'a reported five-hour limit still constrains admission');
  for (const invalid of [{ usedPercent: 101 }, { windowDurationMins: 10080 }, { resetsAt: new Date(now).toISOString() }, { resetsAt: undefined }]) {
    assert.throws(() => evaluate([weekly, { ...five, ...invalid }]));
  }
  assert.throws(() => evaluate([five]), 'a five-hour window cannot replace the weekly reading');
  assert.throws(() => evaluate([weekly, weekly]), /ambiguous/);
  assert.throws(() => evaluate([weekly, five, five]), /ambiguous/);
});
test('global priority wins, then largest eligible project, then rotation and oldest', () => {
  const task = (id: string, p: string, priority: string) => ({ id, key: id, projectId: p, priority, createdAt: '2026-01-01' });
  const tasks = [task('A-1', 'A', 'high'), task('A-2', 'A', 'high'), task('B-1', 'B', 'urgent')];
  assert.equal(selectTicket(tasks, 'B', ['A', 'B'])?.key, 'B-1');
  assert.equal(selectTicket([...tasks.slice(0, 2), task('B-2', 'B', 'high')], 'A', ['A', 'B'])?.projectId, 'A');
  assert.equal(selectTicket([tasks[0], task('B-2', 'B', 'high')], 'A', ['A', 'B'])?.projectId, 'B');
});
test('v2 thread status classifies every run state', () => {
  const executingStatuses = ['preparing', 'queued', 'starting', 'running'];
  const terminalStatuses = ['idle', 'completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'];
  for (const status of executingStatuses) {
    const t = v2Thread({ status });
    assert.equal(executing(t), true, status); assert.equal(waiting(t), false, status); assert.equal(stalledMonitor(t), false, status);
  }
  for (const status of terminalStatuses) {
    const t = v2Thread({ status });
    assert.equal(executing(t), false, status); assert.equal(waiting(t), false, status); assert.equal(stalledMonitor(t), false, status);
  }
  const t = v2Thread({ status: 'waiting' });
  assert.equal(waiting(t), false); assert.equal(executing(t), true); assert.equal(stalledMonitor(t), false);
  assert.equal(executing(v2Thread({ status: 'completed', activeRunId: 'run-2' })), true, 'an active run executes whatever the latest run reports');
  assert.throws(() => threadSchema.parse(v2Thread({ status: 'paused' })), 'an unknown status is an incompatible contract');
  assert.equal(threadSchema.parse(v2Thread()).status, 'completed');
});
test('internal requests hold execution capacity; only human requests wait for a person', () => {
  for (const status of ['running', 'waiting', 'completed']) {
    for (const kind of ['dynamic_tool_call', 'auth_refresh', 'user_input', 'exec_command_approval', 'future_request']) {
      const t = v2Thread({ status, pendingRuntimeRequest: { kind, createdAt: new Date().toISOString() }, pendingBackgroundTasks: [{ taskId: 'watch', kind: 'monitor' }] });
      const human = !['dynamic_tool_call', 'auth_refresh'].includes(kind);
      assert.equal(waiting(t), human, `${status}/${kind}`);
      assert.equal(executing(t), !human, `${status}/${kind}`);
      assert.equal(providerExecuting(t, new Map()), !human, `${status}/${kind}`);
      assert.equal(stalledMonitor(t), false, 'pending requests cannot be stopped as stalled monitors');
    }
  }
  const localCommand = v2Thread({ status: 'waiting', pendingRuntimeRequest: { kind: 'user_input', createdAt: new Date().toISOString() }, pendingBackgroundTasks: [{ taskId: 'local', kind: 'command' }] });
  assert.equal(executing(localCommand), false);
  assert.equal(providerExecuting(localCommand, new Map()), false, 'local commands never count as provider execution');
});
test('pending commands on a settled turn are a background wait, never a human or provider wait', () => {
  const now = new Date().toISOString(), command = { taskId: 'validation', kind: 'command' };
  const cases: [string, Record<string, unknown>, boolean][] = [
    ['command only', {}, true],
    ['expired monitor', { pendingBackgroundTasks: [command, { taskId: 'watch', kind: 'monitor' }] }, true],
    ['no commands', { pendingBackgroundTasks: [] }, false],
    ['human request', { pendingRuntimeRequest: { kind: 'user_input', createdAt: now } }, false],
    ['internal handoff', { status: 'waiting', pendingRuntimeRequest: { kind: 'dynamic_tool_call', createdAt: now } }, false],
    ['active turn', { status: 'running', activeRunId: 'run-2' }, false],
    ['worker', { pendingBackgroundTasks: [command, { taskId: 'worker', kind: 'future_kind' }] }, false],
    ['fresh monitor', { updatedAt: now, latestRunCompletedAt: now, pendingBackgroundTasks: [command, { taskId: 'watch', kind: 'monitor' }] }, false],
    ['stopped run', { status: 'interrupted' }, false],
    ['orphaned run', { status: 'queued', activeRunId: 'run-1', orphanedRun: true }, false],
  ];
  for (const [name, overrides, expected] of cases) {
    const t = v2Thread({ pendingBackgroundTasks: [command], ...overrides });
    assert.equal(commandWait(t), expected, name);
    if (expected) assert.equal(providerExecuting(t, new Map()), false, `${name} holds no provider slot`);
  }
});
test('a pending runtime request releases the slot; a resume or background worker takes it', () => {
  const request = { id: 'request-1', kind: 'user_input', createdAt: '2026-01-01T00:00:00.000Z' };
  const t = v2Thread({ status: 'running', activeRunId: 'run-1', pendingRuntimeRequest: request });
  assert.equal(waiting(t), true); assert.equal(executing(t), false);
  t.pendingRuntimeRequest = null; assert.equal(executing(t), true);
  t.pendingRuntimeRequest = request; t.status = 'completed'; t.activeRunId = null;
  t.pendingBackgroundTasks = [{ taskId: 'bash-1', kind: 'command' }];
  assert.equal(waiting(t), true); assert.equal(executing(t), false);
  for (const kind of ['subagent', 'background_task', 'future_kind']) {
    assert.equal(executing(v2Thread({ pendingBackgroundTasks: [{ taskId: 'task-1', kind }] })), true, kind);
  }
  t.pendingBackgroundTasks = []; t.pendingRuntimeRequest = null; t.status = 'failed';
  assert.equal(executing(t), false);
});
test('an orphaned run does not execute, but its background worker still does', () => {
  const t = v2Thread({ status: 'queued', activeRunId: 'run-1', orphanedRun: true });
  assert.equal(threadSchema.parse(t).orphanedRun, true);
  assert.equal(executing(t), false); assert.equal(providerExecuting(t, new Map()), false);
  assert.equal(waiting(t), false); assert.equal(stalledMonitor(t), false);
  t.pendingBackgroundTasks = [{ taskId: 'task-1', kind: 'background_task' }];
  assert.equal(executing(t), true); assert.equal(providerExecuting(t, new Map()), true);
  t.pendingBackgroundTasks = []; t.orphanedRun = false;
  assert.equal(executing(t), true); assert.equal(providerExecuting(t, new Map()), true);
});
test('an old passive monitor is not execution, but a live run or background worker is', () => {
  const old = new Date(Date.now() - 2 * 3_600_000).toISOString();
  const monitor = [{ taskId: 'pull-request-watch:1', description: 'Watching pull request #1', kind: 'monitor' }];
  const t = v2Thread({ status: 'completed', updatedAt: old, latestRunCompletedAt: old, pendingBackgroundTasks: monitor });
  assert.equal(stalledMonitor(t), true);
  assert.equal(executing(t), false, 'the overnight monitor must not hold the slot forever');
  assert.equal(executing(t, 30, false), false, 'a passive watcher never counts as personal execution');
  t.updatedAt = new Date().toISOString(); assert.equal(executing(t), true, 'fresh CI monitoring keeps the job live');
  assert.equal(stalledMonitor(t), false);
  t.updatedAt = old; t.latestRunCompletedAt = new Date().toISOString();
  assert.equal(stalledMonitor(t), false, 'a recently completed run renews the monitor');
  t.latestRunCompletedAt = old; t.status = 'running'; t.activeRunId = 'run-2';
  assert.equal(executing(t), true); assert.equal(stalledMonitor(t), false);
  t.status = 'completed'; t.activeRunId = null; t.pendingBackgroundTasks = [...monitor, { taskId: 'bash-1', kind: 'command' }];
  assert.equal(executing(t), false); assert.equal(stalledMonitor(t), false, 'mixed local commands never authorize monitor timeout cancellation');
  t.status = 'interrupted'; t.pendingBackgroundTasks = monitor;
  assert.equal(executing(t), false); assert.equal(stalledMonitor(t), false, 'a stopped thread has nothing left to stop');
  t.status = 'idle'; assert.equal(stalledMonitor(t), true, 'a watch on a thread without runs can stall too');
});
test('pull request watches respect CI and merge wait deadlines', ctx => {
  const monitor = { taskId: 'pull-request-watch:1', kind: 'monitor' };
  const other = { taskId: 'log-stream', kind: 'monitor' };
  const pr = (checksPending: boolean, until?: string) => ({ url: 'https://github.com/o/r/pull/1', source: 'created', watch: { checksPending, until } });
  const t = v2Thread({ pullRequests: [pr(false, 'merged')], pendingBackgroundTasks: [monitor] });
  let idleMinutes = 92;
  ctx.mock.method(Date, 'now', () => Date.parse(t.updatedAt) + idleMinutes * 60_000);
  assert.equal(stalledMonitor(t, 30), false, 'a merge watch must survive 92 idle minutes after head CI finishes');
  assert.equal(executing(t, 30), true);
  assert.equal(executing(t, 30, false), false, 'the watch is passive');
  idleMinutes = 359;
  assert.equal(stalledMonitor(t), false);
  idleMinutes = 360;
  assert.equal(stalledMonitor(t), true);
  assert.equal(executing(t), false);
  assert.equal(stalledMonitor(t, 480), false, 'a longer configured timeout wins');
  idleMinutes = 480;
  assert.equal(stalledMonitor(t, 480), true);
  t.pullRequests = [pr(true)];
  assert.equal(stalledMonitor(t), false, 'running CI is progress at any age');
  assert.equal(executing(t), true);

  idleMinutes = 30;
  t.pullRequests = [pr(false)];
  assert.equal(stalledMonitor(t), true, 'finished checks alone do not extend the timeout');
  t.pullRequests = [pr(false, 'merged')];
  t.pendingBackgroundTasks = [monitor, other];
  assert.equal(stalledMonitor(t), true, 'a merge watch cannot keep an unrelated monitor alive');
  t.pendingBackgroundTasks = [other];
  assert.equal(stalledMonitor(t), true, 'a linked PR alone does not make a monitor a PR watch');
});
test('ticket ownership matches exact numbers in branches and titles', () => {
  assert.equal(mentionsTicket('fix/APP-13-bug', 'APP-13'), true);
  assert.equal(mentionsTicket('APP-130', 'APP-13'), false);
  assert.equal(mentionsTicket('TOAPP-13', 'APP-13'), false);
});
test('a subagent title does not claim the ticket it was asked to read or redraft', () => {
  const lineage = { rootThreadId: 'root', parentThreadId: 'root', relationshipToParent: 'subagent' };
  assert.equal(threadReferencesTicket(projectRuns([v2Thread({ id: 'sub', title: 'Redraft APP-13 and APP-7', branch: 'feat/other', lineage })])[0], 'project-1', 'APP-13'), false);
  assert.equal(threadReferencesTicket(projectRuns([v2Thread({ id: 'root', title: 'Redraft APP-13 and APP-7', branch: 'feat/other' })])[0], 'project-1', 'APP-13'), true);
  assert.equal(threadReferencesTicket(projectRuns([v2Thread({ id: 'root', title: 'Other work', branch: 'fix/APP-13-bug' })])[0], 'project-1', 'APP-13'), true);
});
test('job ownership survives reopen and prohibits duplicate ticket jobs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-test-'));
  try {
    const a = new Store(dir); const job = { id: 'job1', taskId: 'ticket1', state: 'dispatching' } as Job;
    a.save(job); a.close(); const b = new Store(dir);
    assert.equal(b.jobs()[0].state, 'dispatching');
    assert.throws(() => b.save({ ...job, id: 'job2' })); b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('unknown settings are rejected instead of silently weakening policy', () => {
  assert.throws(() => configSchema.parse({ enabled: true, typo: 1 }));
});
test('subagent descendants are transitive, exclude other relationships, and tolerate cycles', () => {
  const child = (id: string, parentThreadId: string, relationshipToParent = 'subagent') => v2Thread({ id, lineage: { rootThreadId: 'root', parentThreadId, relationshipToParent } });
  const threads = [child('root', 'grandchild'), child('child', 'root'), child('grandchild', 'child'), child('fork', 'root', 'fork'), child('fork-child', 'fork'), child('foreign', 'other'), v2Thread({ id: 'plain' })];
  assert.deepEqual(subagentDescendants(projectRuns(threads), 'root').map(t => t.id), ['child', 'grandchild']);
  assert.deepEqual(subagentDescendants(projectRuns(threads), 'plain'), []);
});

test('the up-next order rotates projects the way dispatch does', () => {
  const t = (key: string, projectId: string, priority: string, createdAt: string) => ({ id: key, key, projectId, priority, createdAt });
  const order = queueOrder([t('A-2', 'A', 'high', '2026-01-02'), t('A-1', 'A', 'high', '2026-01-01'), t('B-1', 'B', 'high', '2026-01-03'), t('A-3', 'A', 'low', '2026-01-01')], 'A', ['A', 'B']);
  // Within a tier the project holding more tickets goes first; the rotation only breaks ties.
  assert.deepEqual(order.map(x => x.key), ['A-1', 'B-1', 'A-2', 'A-3']);
  assert.deepEqual(queueOrder([], null, ['A']), []);
  let reads = 0;
  const rows = Array.from({ length: 300 }, (_, i) => ({
    ...t(String(i), 'A', i % 2 ? 'urgent' : 'medium', String(i).padStart(3, '0')),
    get projectId() { reads++; return ['A', 'B', 'C'][i % 3]; },
  }));
  const result = queueOrder(rows, 'A', ['A', 'B', 'C']);
  assert.equal(result.length, rows.length);
  assert.ok(reads <= 5 * rows.length, 'ordering should group projects without rescanning the backlog for each pick');
  assert.deepEqual(result.slice(0, 3).map(row => row.key), ['1', '5', '3']);
  const outside = [t('X-1', 'X', 'urgent', '1'), t('Y-1', 'Y', 'low', '1'), t('A-1', 'A', 'low', '1')];
  assert.deepEqual(queueOrder(outside, null, ['A']).map(row => row.key), ['X-1', 'A-1', 'Y-1']);
});

test('branch prefixes follow the ticket kind label in conventional-commit terms', () => {
  const labels = (...names: string[]) => names.map(name => ({ name }));
  assert.equal(branchKind(labels('sf', 'high', 'bug')), 'fix');
  assert.equal(branchKind(labels('sec', 'med')), 'fix');
  assert.equal(branchKind(labels('feat')), 'feat');
  assert.equal(branchKind(labels('ux')), 'feat');
  assert.equal(branchKind(labels('perf')), 'perf');
  assert.equal(branchKind(labels('docs')), 'docs');
  assert.equal(branchKind(labels('high', 'app')), 'chore', 'no kind label falls back to chore');
});

test('terminal command-only work releases execution while workers and handoffs stay protected', () => {
  const command = { taskId: 'server', kind: 'command' };
  const t = v2Thread({ pendingBackgroundTasks: [command] });
  assert.equal(executing(t), false, 'a completed run with only a local command is not executing');
  assert.equal(providerExecuting(t, new Map()), false);
  for (const kind of ['subagent', 'background_task', 'future_kind']) {
    t.pendingBackgroundTasks = [command, { taskId: 'worker', kind }];
    assert.equal(executing(t), true, kind);
  }
  t.pendingBackgroundTasks = [command]; t.activeRunId = 'run';
  assert.equal(executing(t), true);
  t.activeRunId = null; t.pendingRuntimeRequest = { kind: 'dynamic_tool_call', createdAt: t.updatedAt };
  assert.equal(executing(t), true);
  t.pendingRuntimeRequest.kind = 'user_input';
  assert.equal(waiting(t), true); assert.equal(executing(t), false);
});
