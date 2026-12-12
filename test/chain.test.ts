import { projectRuns, v2Thread } from './v2-fixture.ts';
import { mockTracker, ticket, json, until, fixture } from './tracker-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { configSchema } from '../src/config.ts';
import { T3 } from '../src/t3/clients.ts';
import { Kanvil } from '../src/kanvil.ts';
import { Store } from '../src/store.ts';
import { cycle, runPlans, cancelPlan, dismissPlanTicket, setPlanOverrides, orderPlans, refreshInventory, readStatus, readCachedStatus } from '../src/scheduler.ts';
import type { OverrideLimits } from '../src/config.ts';
import type { Thread } from '../src/t3/run.ts';
import { mockLaunchConnection, dispatchFixture, serviceFixture, deferred } from './dispatch-fixture.ts';
import { savedOperations } from '../src/operations.ts';

const dryRunCases = [
  { name: 'runnable ticket', options: {}, start: ['FIX-1'], wait: [] },
  { name: 'runnable ticket with chain', options: { chain: 'all' }, start: ['FIX-1'], wait: [] },
  { name: 'blocked ticket', options: {}, blocked: true, start: [], wait: ['FIX-2', 'FIX-1'] },
  { name: 'first blocker', options: { chain: 'first' }, blocked: true, start: ['FIX-2'], wait: ['FIX-1'] },
  { name: 'whole chain', options: { chain: 'all' }, blocked: true, start: ['FIX-2'], wait: ['FIX-1'] },
  { name: 'whole chain with a preset', options: { chain: 'all', model: 'sol' }, blocked: true, start: ['FIX-2'], wait: ['FIX-1'] },
  { name: 'Epic with one free slot', options: { epic: 'epic' }, blocked: true, start: ['FIX-2'], wait: ['FIX-1', 'FIX-3'] },
  { name: 'runnable ticket with the provider off', options: { overrideLimits: [] }, providerOff: true, start: [], wait: ['FIX-1'] },
  { name: 'invalid model', options: { model: 'missing' }, start: [], wait: ['FIX-1'] },
] as const;

for (const scenario of dryRunCases) test(`dispatch dry run leaves plans and events unchanged for ${scenario.name}`, async t => {
  const f = serviceFixture(t);
  const epic = 'epic' in scenario.options;
  if ('blocked' in scenario) f.tasks[1].status = 'todo';
  if (epic) {
    f.tasks.push(f.task('other', 3, 'todo'));
    f.epics.push({ id: 'epic', title: 'Launch', archived: false, members: ['root', 'blocker', 'other'], restrictedCount: 0 });
  }
  if ('providerOff' in scenario) setConfig(f, () => { f.c.concurrency.codex = 0; });
  const state = () => ({ plans: f.store.plans(), events: f.store.events(), jobs: f.store.jobs(), requests: savedOperations(f.c.stateDir) });
  const before = state();
  const { code, data } = await f.internal.handle({ type: 'dispatch', options: {
    ...epic ? {} : { ticket: 'FIX-1' }, model: 'auto',
    overrideLimits: epic ? [] : true, ...scenario.options, dryRun: true,
  } });
  const after = state();
  assert.deepEqual(after.plans, before.plans, 'no plan persisted');
  assert.deepEqual(after.events, before.events, 'no event recorded');
  assert.deepEqual(after.jobs, before.jobs, 'no job ownership reserved');
  assert.deepEqual(after.requests, before.requests, 'no launch request persisted');
  assert.equal(f.launches.length, 0);
  assert.equal(data.dryRun, true);
  assert.equal('planId' in data, false);
  assert.deepEqual(data.wouldStart, scenario.start);
  assert.deepEqual(data.wouldWait, scenario.wait);
  assert.equal(code, scenario.start.length ? 0 : 1);
  if (scenario.start.length) assert.equal(data.reason, 'would-dispatch');
});

// FIX-50 is blocked by FIX-49, FIX-48, and FIX-47; FIX-48 is blocked by FIX-13. The user may run the first
// runnable blocker, or the whole chain in priority order within the run limits, then FIX-50.
test('a blocked manual ticket offers its chain, runs the first blocker, or runs the whole chain to the target', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-chain-')), repo = join(dir, 'repo'); mkdirSync(repo);
  execFileSync('/usr/bin/git', ['init', '-q', repo]);
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "[]\\n"\n', { mode: 0o755 });
  const oldPath = process.env.PATH, oldConfig = process.env.T3_FACTORY_CONFIG;
  process.env.PATH = `${dir}:${oldPath}`; process.env.T3_FACTORY_CONFIG = join(dir, 'config.jsonc');
  writeFileSync(join(dir, 'discovery.md'), 'Discover.'); writeFileSync(join(dir, 'skill'), '# Software factory');
  const budget = { reservePercent: 0, minRemainingPercent: 0 };
  const c = configSchema.parse({ enabled: false, pollSeconds: 60, idleMinutes: 30, maxWaitingPRs: null, concurrency: { claude: 2, codex: 1 },
    models: [{ id: 'opus', name: 'Opus', model: { instanceId: 'claudeAgent', model: 'claude-opus-5' }, automatic: true, maxDifficulty: 'high' }, { id: 'sol', name: 'Sol', model: { instanceId: 'codex', model: 'gpt-5.6-sol' }, automatic: false, maxDifficulty: 'high' }],
    quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
    runtimeMode: 'full-access', stateDir: join(dir, 'state'), t3: { url: 'http://127.0.0.1:3773', credentialFile: join(dir, 'unused') },
    tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' },
    discovery: { promptFile: join(dir, 'discovery.md'), emptyCooldownHours: 24 }, factorySkill: join(dir, 'skill'),
    projects: [{ name: 'FIX', key: 'FIX', enabled: true, trackerProjectId: 'FIX', runtimeProjectId: 'FIX', repoPath: repo, githubRepo: 'fixture/FIX', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'], priorityLabels: ['security'] }],
  });
  writeFileSync(process.env.T3_FACTORY_CONFIG, JSON.stringify(c));
  const task = (number: number, priority: string, labels: string[]) => ({ id: `task-${number}`, projectId: 'FIX', title: `Work ${number}`, number, status: 'todo', priority, createdAt: `2026-01-${String(number).padStart(2, '0')}T00:00:00Z`, labels: labels.map(name => ({ name })) });
  const tasks = [task(50, 'urgent', ['sf', 'med']), task(49, 'low', ['sf', 'low']), task(48, 'high', ['sf', 'med']), task(47, 'medium', ['low', 'bug']), task(13, 'low', ['sf', 'low', 'security'])];
  const relations = [
    { sourceTaskId: 'task-49', targetTaskId: 'task-50', relationType: 'blocks' }, { sourceTaskId: 'task-48', targetTaskId: 'task-50', relationType: 'blocks' },
    { sourceTaskId: 'task-47', targetTaskId: 'task-50', relationType: 'blocks' }, { sourceTaskId: 'task-13', targetTaskId: 'task-48', relationType: 'blocks' },
  ];
  const providers = ['claudeAgent', 'codex'].map(instanceId => ({ instanceId, driver: instanceId, status: 'ready', installed: true, enabled: true, models: c.models.filter(m => m.model.instanceId === instanceId).map(m => ({ slug: m.model.model })) }));
  const threads: Thread[] = [];
  t.mock.method(T3.prototype, 'shell', async () => ({ threads, projects: [{ id: 'FIX', title: 'FIX', workspaceRoot: repo }] }));
  t.mock.method(T3.prototype, 'providers', async () => providers);
  t.mock.method(T3.prototype, 'provider', async (instanceId: string) => ({ ...providers.find(p => p.instanceId === instanceId)!, usageLimits: { checkedAt: new Date(Date.now() + 1000).toISOString(), windows: instanceId === 'codex' ? [{ id: 'primary', usedPercent: 0, windowDurationMins: 10080, resetsAt: new Date(Date.now() + 10080 * 60_000).toISOString() }] : [{ id: 'five_hour', usedPercent: 0, windowDurationMins: 300, resetsAt: new Date(Date.now() + 300 * 60_000).toISOString() }, { id: 'seven_day', usedPercent: 0, windowDurationMins: 10080, resetsAt: new Date(Date.now() + 10080 * 60_000).toISOString() }] } }));
  t.mock.method(T3.prototype, 'detail', async () => ({ messages: [], responses: [] }));
  const launches: Record<string, any>[] = [];
  mockLaunchConnection(t);
  t.mock.method(T3.prototype, 'launch', async (command: Record<string, any>) => {
    launches.push(command);
    // The launched thread shows up as running, so its slot counts and its ticket is owned.
    threads.push(v2Thread({ id: command.threadId, projectId: 'FIX', title: command.title, providerInstanceId: command.modelSelection.instanceId, modelSelection: command.modelSelection, status: 'running', activeRunId: 'run', latestRunCompletedAt: null, updatedAt: new Date().toISOString() }));
    return { ok: true };
  });
  t.mock.method(Kanvil.prototype, 'connect', async () => {}); t.mock.method(Kanvil.prototype, 'close', async () => {});
  mockTracker(t, Kanvil.prototype, async (name: string, args: Record<string, unknown>) => {
    if (name === 'labels') return tasks.flatMap(task => task.labels.map(label => ({ ...label, taskId: task.id, workspaceId: 'workspace' })));
    if (name === 'tickets') return { data: { workspaceId: 'workspace', columns: [{ tasks: tasks.filter(x => !args.status || x.status === args.status) }] }, pagination: { total: tasks.length, totalPages: 1 } };
    if (name === 'ticket') { const { labels, ...task } = tasks.find(task => task.id === args.taskId)!; return task; } // Kanvil's single-task read carries no labels
    if (name === 'relations') return relations.filter(r => r.sourceTaskId === args.taskId || r.targetTaskId === args.taskId);
    throw new Error(name);
  });
  const store = new Store(c.stateDir);
  const finish = (key: string) => { tasks.find(x => `FIX-${x.number}` === key)!.status = 'done'; const job = store.jobs().find(j => j.ticketKey === key)!; job.state = 'complete'; store.save(job); threads.splice(threads.findIndex(x => x.id === job.threadId), 1); };
  try {
    // Paused, the queue still projects: FIX-13, FIX-47 and FIX-49 are ready, FIX-48 follows FIX-13, and FIX-50 follows its direct blockers.
    assert.equal((await cycle(c, store)).reason, 'disabled');
    const projected = JSON.parse(store.get('upNext')!);
    assert.deepEqual(projected.tickets.map((x: any) => [x.key, x.after]), [['FIX-13', []], ['FIX-47', []], ['FIX-49', []], ['FIX-48', ['FIX-13']], ['FIX-50', ['FIX-49', 'FIX-48', 'FIX-47']]]);
    assert.deepEqual(projected.held, []);
    const ask = await cycle(c, store, { manual: true, ticket: 'FIX-50', model: 'auto', overrideLimits: true });
    assert.equal(ask.reason, 'blocked-ticket-plan-required');
    const tree = ask.tree as any;
    assert.equal(tree.target.key, 'FIX-50');
    assert.deepEqual(tree.tickets.map((x: any) => [x.key, x.blockedBy.map((id: string) => tree.tickets.find((y: any) => y.id === id).key)]).sort(), [['FIX-13', []], ['FIX-47', []], ['FIX-48', ['FIX-13']], ['FIX-49', []]]);
    assert.deepEqual(tree.target.blockedBy.length, 3);
    assert.equal(launches.length, 0, 'asking starts nothing');

    // First: the highest-priority blocker that can start now. FIX-13 carries the top priority label, so it goes before urgent-by-field tickets.
    const first = await cycle(c, store, { manual: true, ticket: 'FIX-50', model: 'opus', overrideLimits: true, chain: 'first' });
    assert.equal(first.reason, 'dispatched');
    assert.deepEqual(first.chain, { target: 'FIX-50', picked: 'FIX-13' });
    assert.equal(launches.length, 1);
    finish('FIX-13');

    // All: a chain that fills the free slots now and continues as tickets unblock, then the target.
    const started = await cycle(c, store, { manual: true, ticket: 'FIX-50', model: 'auto', overrideLimits: ['idle', 'reserve', 'labels'], chain: 'all' });
    assert.equal(started.reason, 'plan-started', JSON.stringify(started));
    const planId = started.planId as string;
    // What a running chain overrides can be changed; its later launches read the plan.
    assert.deepEqual(setPlanOverrides(store, planId, ['providers']).overrideLimits, ['providers']);
    assert.deepEqual(setPlanOverrides(store, planId).overrideLimits, [], 'no limit named respects them all');
    assert.deepEqual(store.plan(planId)!.overrideLimits, []);
    setPlanOverrides(store, planId, ['idle', 'reserve', 'labels']);
    assert.deepEqual(launches.slice(1).map(l => l.title), ['Factory: FIX-48', 'Factory: FIX-47'], 'two Claude slots: the two highest-priority unblocked blockers; FIX-47 runs despite lacking the ready label');
    assert.doesNotMatch(launches[2].initialMessage.text, /readiness label/);
    assert.match(launches[2].workspaceStrategy.branch, /^fix\/FIX-47-factory-[0-9a-f]{8}$/, 'a bug ticket gets a fix branch');
    assert.match(launches[1].workspaceStrategy.branch, /^chore\/FIX-48-factory-/, 'no kind label falls back to chore');
    assert.equal(store.plan(planId)!.tickets.find(x => x.key === 'FIX-49')!.note, 'Waiting for a free Claude slot');
    const instances = new Map(providers.map(p => [p.instanceId, p.driver]));
    assert.equal((await runPlans(c, store, new T3(c.runtime), new Kanvil(c.tracker), instances, projectRuns(threads))).length, 0, 'nothing more fits while both slots are busy');
    finish('FIX-48');
    await runPlans(c, store, new T3(c.runtime), new Kanvil(c.tracker), instances, projectRuns(threads));
    assert.deepEqual(launches.slice(3).map(l => l.title), ['Factory: FIX-49']);
    assert.match(launches[1].initialMessage.text, /Manual dispatch/, 'the launches made as the user chose the chain are manual');
    assert.doesNotMatch(launches[3].initialMessage.text, /Manual dispatch/, 'a continuation keeps the automatic policy');
    assert.match(launches[3].initialMessage.text, /Started by a chain the user requested/);
    finish('FIX-47'); finish('FIX-49');
    await runPlans(c, store, new T3(c.runtime), new Kanvil(c.tracker), instances, projectRuns(threads));
    assert.deepEqual(launches.slice(4).map(l => l.title), ['Factory: FIX-50'], 'the target starts once every ticket ahead of it is done');
    finish('FIX-50');
    await runPlans(c, store, new T3(c.runtime), new Kanvil(c.tracker), instances, projectRuns(threads));
    assert.equal(store.plan(planId)!.state, 'done');
    assert.throws(() => cancelPlan(store, planId), /not active/);
    assert.throws(() => setPlanOverrides(store, planId, true), /not active/, 'a finished chain keeps the overrides it ran with');
    assert.deepEqual(store.events(20).filter(e => e.kind.startsWith('plan.')).map(e => e.text).toReversed(), ['Chain to FIX-50 started with 3 tickets ahead of it', 'Chain to FIX-50 finished']);
  } finally {
    store.close();
    process.env.PATH = oldPath; process.env.T3_FACTORY_CONFIG = oldConfig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every launch of a chain applies the overrides chosen when it started: the launches made as the user chooses it, and the ones that follow.
const startChain = async (f: ReturnType<typeof dispatchFixture>, options: { provider?: 'codex'; overrideLimits: OverrideLimits }) => {
  f.tasks[1].status = 'todo';
  const result = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', model: 'auto', ...options, chain: 'all' }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started', JSON.stringify(result));
  return result.planId as string;
};
const finishBlocker = (f: ReturnType<typeof dispatchFixture>) => {
  const blocker = f.store.jobs().find(job => job.ticketKey === 'FIX-2')!; blocker.state = 'complete'; f.store.save(blocker); f.tasks[1].status = 'done';
};
const advance = (f: ReturnType<typeof dispatchFixture>) => runPlans(f.c, f.store, f.t3, f.kanvil, new Map([['codex', 'codex']]), projectRuns(f.threads));
const setConfig = (f: ReturnType<typeof dispatchFixture>, change: () => void) => { change(); writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c)); };

test('a provider hold cannot queue a ticket on manual-only presets', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => { f.c.models[0].automatic = false; f.c.concurrency.codex = 0; });
  const result = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', provider: 'codex', model: 'auto', overrideLimits: ['idle'] }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'no-ready-model');
  assert.equal(f.store.plans().length, 0);
});

test('a chain with the provider override runs every launch past provider capacity, and its forced provider survives', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => {
    const [sol] = f.c.models;
    f.c.models.push({ ...sol, id: 'astra', name: 'Astra', model: { ...sol.model, model: 'fixture-astra' } });
    sol.automatic = false;
    f.c.concurrency.codex = 0;
  });
  const planId = await startChain(f, { provider: 'codex', overrideLimits: true });
  assert.equal(f.store.plan(planId)!.provider, 'codex');
  assert.equal(f.launches.length, 1, 'the first blocker starts with its provider set to Off');
  finishBlocker(f);
  await advance(f);
  assert.equal(f.launches.length, 2, 'the target starts later under the same override');
  assert.equal((f.launches[1] as any).modelSelection.instanceId, 'codex');
  assert.deepEqual(f.launches.map((launch: any) => launch.modelSelection.model), ['fixture-astra', 'fixture-astra']);
});

test('a held queue starts nothing, whatever the chain overrides, until it is released', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => { f.c.queue.enabled = false; });
  const planId = await startChain(f, { overrideLimits: true });
  assert.equal(f.launches.length, 0, 'the chain is accepted without a launch');
  assert.equal(f.store.plan(planId)!.tickets.find(ticket => ticket.key === 'FIX-2')?.note, 'Queued runs are held');
  setConfig(f, () => { f.c.queue.enabled = true; });
  await advance(f);
  assert.equal(f.launches.length, 1, 'the first blocker starts once the queue is released');
});

test('a running chain shows a ticket\'s hold until it is lifted', async t => {
  const f = dispatchFixture(t);
  const planId = await startChain(f, { overrideLimits: true });
  const target = () => f.store.plan(planId)!.target!;
  f.tasks[0].holdReason = 'waiting on legal';
  await advance(f);
  assert.match(target().hold ?? '', /waiting on legal/);
  f.tasks[0].holdReason = null;
  await advance(f);
  assert.equal(target().hold, undefined);
});

test('a chain without the provider override waits for capacity at every launch', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  const planId = await startChain(f, { overrideLimits: ['idle', 'reserve', 'labels'] });
  assert.equal(f.launches.length, 0);
  assert.equal(f.store.plan(planId)!.tickets[0].note, 'Waiting for a free Codex slot');
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await advance(f);
  assert.equal(f.launches.length, 1, 'the blocker starts when a slot opens');
  finishBlocker(f);
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  await advance(f);
  assert.equal(f.launches.length, 1, 'a later launch still waits');
});

test('a ticket its chain keeps waiting starts when the owner starts it by name with every limit overridden, and the chain goes on', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  const planId = await startChain(f, { overrideLimits: ['idle', 'reserve', 'labels'] });
  assert.equal(f.launches.length, 0, 'the chain waits for a slot');
  const forced = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-2', model: 'auto', overrideLimits: true }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(forced.reason, 'dispatched', JSON.stringify(forced));
  assert.equal(f.launches.length, 1, 'the named start passes the limit its chain respects');
  assert.equal(f.store.plan(planId)!.state, 'active', 'the chain keeps its place');
  finishBlocker(f);
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await advance(f);
  assert.equal(f.launches.length, 2, 'the chain goes on to its target once the forced run is done');
});

for (const [name, overrideLimits, launches] of [['with', ['labels'], 2], ['without', ['idle'], 1]] as const) test(`a chain ${name} the label override ${name === 'with' ? 'passes a full label' : 'waits for the label'} on a later launch`, async t => {
  const f = dispatchFixture(t);
  const planId = await startChain(f, { overrideLimits: [...overrideLimits] });
  assert.equal(f.launches.length, 1);
  finishBlocker(f);
  // Another run holds the only slot for the label the target carries.
  const held = { ...f.store.jobs()[0], id: 'other', taskId: 'other', ticketKey: 'FIX-9', threadId: 'other-thread', state: 'waiting' as const, labels: ['med'] };
  f.store.save(held);
  setConfig(f, () => { f.c.projects[0].labelLimits = { med: { limit: 1, mode: 'full' } }; });
  await advance(f);
  assert.equal(f.launches.length, launches);
  if (launches === 1) assert.match(f.store.plan(planId)!.target!.note ?? '', /free med slot/);
});

test('shared dependency ancestors reuse reads without becoming cycles', async t => {
  const f = dispatchFixture(t);
  for (const [n, id] of ['left', 'right', 'shared'].entries()) f.tasks.push(f.task(id, n + 3));
  f.relations.splice(0, f.relations.length, ...[
    ['left', 'root'], ['right', 'root'], ['shared', 'left'], ['shared', 'right'],
  ].map(([sourceTaskId, targetTaskId]) => ({ sourceTaskId, targetTaskId, relationType: 'subtask' })));
  assert.equal((await f.run()).reason, 'dispatched');
  assert.equal(f.calls.filter(x => x === 'relations:shared:true').length, 1, 'shared ancestor reads are cached independently of the ancestry path');
});

test('dependency ancestor cycles still refuse dispatch', async t => {
  const f = dispatchFixture(t);
  f.relations.splice(0, 1, { sourceTaskId: 'blocker', targetTaskId: 'root', relationType: 'subtask' }, { sourceTaskId: 'root', targetTaskId: 'blocker', relationType: 'subtask' });
  assert.equal((await f.run()).reason, 'blocked-ticket-plan-required');
  assert.equal(f.launches.length, 0);
});

test('independent final dependency reads fan out with a bound of six', async t => {
  const f = dispatchFixture(t), release = deferred(), started = deferred();
  for (let n = 0; n < 12; n++) { const id = `dep-${n}`; f.tasks.push(f.task(id, n + 3)); f.relations.push({ sourceTaskId: id, targetTaskId: 'root', relationType: 'blocks' }); }
  let active = 0, maximum = 0;
  f.hooks.read = async (name, id, final) => {
    if (final && name === 'ticket' && id.startsWith('dep-')) {
      active++; maximum = Math.max(maximum, active); started.resolve();
      await release.promise; active--;
    }
  };
  const pending = f.run(); await started.promise;
  await new Promise(resolve => setImmediate(resolve));
  const simultaneous = active;
  release.resolve(); assert.equal((await pending).reason, 'dispatched');
  assert.equal(simultaneous, 6, 'independent dependencies must start together up to the read bound');
  assert.equal(maximum, 6, 'dependency reads cannot exceed the bound');
  for (let n = 0; n < 12; n++) assert.equal(f.calls.filter(x => x === `ticket:dep-${n}:true`).length, 1);
});

test('cancelling a chain during suspended final validation cannot launch or restore the plan', async t => {
  const f = dispatchFixture(t), { ReadContext } = await import('../src/read-context.ts');
  const target = { ...f.tasks[0], key: 'FIX-1', projectId: 'FIX', difficulty: 'med' as const, labels: [], runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'chain', createdAt: new Date().toISOString(), target, tickets: [], model: 'sol', overrideLimits: [], state: 'active' });
  let cancelled = false;
  f.hooks.quota = async refresh => { if (refresh && !cancelled) { cancelPlan(f.store, 'chain'); cancelled = true; } };
  const context = new ReadContext();
  const results = await context.run(() => runPlans(f.c, f.store, f.t3, f.kanvil, new Map([['codex', 'codex']]), []));
  assert.equal(cancelled, true);
  assert.equal(f.launches.length, 0);
  assert.equal(f.store.plan('chain')!.state, 'cancelled');
  assert.equal(results[0].reason, 'plan-cancelled-before-dispatch');
});

test("overrides changed while a pass advances the plan are kept, not written back", async t => {
  const f = dispatchFixture(t), { ReadContext } = await import('../src/read-context.ts');
  const target = { ...f.tasks[0], key: 'FIX-1', projectId: 'FIX', difficulty: 'med' as const, labels: [], runnable: true, blockedBy: [], done: false };
  f.store.savePlan({ id: 'chain', createdAt: new Date().toISOString(), target, tickets: [], model: 'sol', overrideLimits: ['idle', 'reserve'], state: 'active' });
  let changed = false;
  f.hooks.quota = async () => { if (!changed) { setPlanOverrides(f.store, 'chain', ['labels']); changed = true; } };
  await new ReadContext().run(() => runPlans(f.c, f.store, f.t3, f.kanvil, new Map([['codex', 'codex']]), []));
  assert.equal(changed, true);
  assert.deepEqual(f.store.plan('chain')!.overrideLimits, ['labels'], "the pass saves the plan with the owner's change");
});

// Epics: a plan with no target that follows its members. Every scenario starts through the real dispatch path.
const epicFixture = (t: test.TestContext, ...members: string[]) => {
  const f = dispatchFixture(t);
  f.relations.splice(0);
  f.tasks.splice(0, f.tasks.length, ...members.map((id, n) => f.task(id, n + 1, 'todo')));
  f.epics.push({ id: 'epic', title: 'Launch', archived: false, members: [...members], restrictedCount: 0 });
  setConfig(f, () => { f.c.concurrency.codex = 5; });
  return f;
};
const limits: OverrideLimits = ['idle', 'reserve', 'labels'];
const startEpic = (f: ReturnType<typeof dispatchFixture>, options: Record<string, unknown> = {}) => cycle(f.c, f.store, { manual: true, epic: 'epic', model: 'auto', overrideLimits: limits, ...options } as any, { runtime: f.t3, tracker: f.kanvil }) as Promise<Record<string, any>>;
const titles = (f: ReturnType<typeof dispatchFixture>) => f.launches.map(l => (l as any).title.replace('Factory: ', '')).toSorted();
const finishTicket = (f: ReturnType<typeof dispatchFixture>, id: string, status = 'done') => {
  f.tasks.find(task => task.id === id)!.status = status;
  const job = f.store.jobs().find(job => job.taskId === id);
  if (job) { job.state = 'complete'; f.store.save(job); }
};
const blocks = (f: ReturnType<typeof dispatchFixture>, source: string, target: string) => f.relations.push({ sourceTaskId: source, targetTaskId: target, relationType: 'blocks' });
const plan = (f: ReturnType<typeof dispatchFixture>) => f.store.plans().at(-1)!;
const foreign = (f: ReturnType<typeof dispatchFixture>, id: string, status = 'todo') => { const task = { ...f.task(id, 7, status), projectId: 'OTHER', key: 'OTHER-7' }; f.tasks.push(task); return task; };

test('an Epic exposes a member status refusal before checking provider capacity and clears it on refresh', async t => {
  const f = epicFixture(t, 'a', 'b');
  f.tasks[0].status = 'in_progress';
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  assert.equal((await startEpic(f)).reason, 'plan-started');
  const projected = () => readStatus(f.c, f.store).plans.find(p => p.id === plan(f).id)!.tickets;
  assert.deepEqual(projected().map(t => t.launchBlock?.reason), ['Ticket is in_progress; it must be in todo', undefined]);
  f.tasks[0].status = 'todo';
  await advance(f);
  assert.deepEqual(projected().map(t => t.launchBlock?.reason), [undefined, undefined]);
  assert.equal(f.launches.length, 0);
});

test('an Epic starts every free member at once and the rest as their blockers finish, then ends without an extra launch', async t => {
  const f = epicFixture(t, 'a', 'b', 'c');
  blocks(f, 'a', 'c');
  const started = await startEpic(f, { model: 'sol' });
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  assert.deepEqual([(f.kanvil.epics as any).mock.calls[0].arguments, (f.kanvil.epicTickets as any).mock.calls[0].arguments], [[true], ['epic', true]], 'a start never acts on a cached Epic reading');
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2'], 'both free members start in the same pass');
  assert.equal(plan(f).target, undefined);
  assert.deepEqual(plan(f).epic, { id: 'epic', title: 'Launch', restrictedCount: 0 });
  await advance(f);
  assert.equal(f.launches.length, 2, 'a blocked member waits');
  finishTicket(f, 'a'); await advance(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2', 'FIX-3'], 'it starts once its blocker is finished in Kanvil');
  assert.equal((f.launches[2] as any).modelSelection.model, 'fixture-sol', 'a later launch keeps the chosen model');
  assert.match((f.launches[2] as any).initialMessage.text, /Started by a chain the user requested/);
  finishTicket(f, 'b'); finishTicket(f, 'c'); await advance(f);
  assert.equal(plan(f).state, 'done');
  assert.equal(f.launches.length, 3, 'a plan with no target launches nothing extra');
  assert.deepEqual(f.store.events(20).filter(e => e.kind.startsWith('plan.')).map(e => e.text).toReversed(), ['Epic Launch started with 3 tickets', 'Epic Launch finished']);
});

test('an Epic applies its overrides on every pass, and limits it did not override still cap it', async t => {
  const f = epicFixture(t, 'a', 'b', 'c');
  blocks(f, 'a', 'c');
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await startEpic(f);
  assert.deepEqual(titles(f), ['FIX-1'], 'one provider slot starts one ticket');
  assert.equal(plan(f).tickets.find(ticket => ticket.id === 'b')!.note, 'Waiting for a free Codex slot');
  const overridden = epicFixture(t, 'a', 'b', 'c');
  blocks(overridden, 'a', 'c');
  setConfig(overridden, () => { overridden.c.concurrency.codex = 1; });
  await startEpic(overridden, { overrideLimits: true });
  assert.deepEqual(titles(overridden), ['FIX-1', 'FIX-2'], 'the provider override passes capacity at the start');
  finishTicket(overridden, 'a'); await advance(overridden);
  assert.deepEqual(titles(overridden), ['FIX-1', 'FIX-2', 'FIX-3'], 'and on a later pass');
});

test('an Epic plan follows membership, and a failed member read keeps its last list and records the error', async t => {
  const f = epicFixture(t, 'a', 'b');
  blocks(f, 'a', 'b');
  await startEpic(f);
  assert.deepEqual(titles(f), ['FIX-1']);
  f.tasks.push(f.task('late', 3, 'todo'));
  f.epics[0].members.push('late');
  f.epics[0].members.splice(f.epics[0].members.indexOf('b'), 1);
  await advance(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-3'], 'a ticket added mid-run joins on the next pass');
  assert.deepEqual(plan(f).tickets.map(ticket => ticket.id).toSorted(), ['a', 'late'], 'a removed ticket without a run leaves');
  f.epics[0].members.splice(0, 1);
  const seed = f.store.jobs()[0];
  for (let i = 0; i < 100; i++) f.store.save({ ...seed, id: 'retired-' + i, state: 'dismissed', reason: 'Retired', taskId: 'old-' + i, threadId: 'old-' + i });
  const reads = t.mock.method(f.store, 'jobSummaries');
  await advance(f);
  assert.deepEqual(plan(f).tickets.map(ticket => ticket.id).toSorted(), ['a', 'late'], 'a removed ticket with a run stays until it finishes');
  assert.equal(reads.mock.calls.filter(call => !call.arguments[0]).length, 0, 'a plan-only pass must not load all job history');
  reads.mock.restore();
  f.epics[0].members.unshift('a');
  f.hooks.epics = async () => { throw new Error('Kanvil unavailable'); };
  finishTicket(f, 'a'); finishTicket(f, 'late'); await advance(f);
  assert.equal(plan(f).state, 'active', 'an unreadable Epic cannot finish');
  assert.deepEqual(plan(f).tickets.map(ticket => [ticket.id, ticket.done]).toSorted(), [['a', true], ['late', true]], 'the last list stays and keeps advancing');
  f.tasks.find(task => task.id === 'late')!.status = 'todo'; await advance(f);
  assert.match(plan(f).tickets.find(ticket => ticket.id === 'late')!.note ?? '', /Kanvil unavailable/, 'the error is recorded in the ticket note');
  f.hooks.epics = async () => {};
  await advance(f);
  assert.doesNotMatch(plan(f).tickets.find(ticket => ticket.id === 'late')!.note ?? '', /Kanvil unavailable/, 'a later good read clears the error');
  finishTicket(f, 'late'); await advance(f);
  assert.equal(plan(f).state, 'done');
});

test('a blocker outside the Epic joins the plan, and a cancelled member cannot stall it', async t => {
  const f = epicFixture(t, 'a', 'b', 'gone', 'c');
  f.tasks.find(task => task.id === 'gone')!.status = 'cancelled';
  f.tasks.push(f.task('outsider', 9, 'todo'));
  blocks(f, 'outsider', 'a'); blocks(f, 'gone', 'b'); blocks(f, 'c', 'a');
  const started = await startEpic(f);
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  const outsider = plan(f).tickets.find(ticket => ticket.id === 'outsider')!;
  assert.equal(outsider.outside, true);
  assert.equal(plan(f).tickets.find(ticket => ticket.id === 'b')!.outside, undefined);
  assert.equal(plan(f).tickets.some(ticket => ticket.id === 'gone'), false, 'a cancelled member has nothing left to run');
  assert.deepEqual(titles(f), ['FIX-2', 'FIX-4', 'FIX-9'], 'a cancelled blocker releases its dependent, through the launch checks too');
  finishTicket(f, 'outsider'); finishTicket(f, 'c', 'cancelled'); await advance(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2', 'FIX-4', 'FIX-9'], 'the member waits for its blocker outside the Epic');
  finishTicket(f, 'a', 'cancelled'); finishTicket(f, 'b'); await advance(f);
  assert.equal(plan(f).state, 'done', 'cancelled members count as finished');
});

test('only an unfinished ticket that cannot start blocks an Epic, and the automatic-runs switch does not', async t => {
  const f = epicFixture(t, 'a', 'b', 'c');
  Object.assign(f.tasks.find(task => task.id === 'c')!, { status: 'done', automationReady: false });
  setConfig(f, () => { f.c.enabled = false; });
  const started = await startEpic(f);
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2']);
});

test('a ticket that loses readiness mid-run waits while the running Epic continues', async t => {
  const f = epicFixture(t, 'a', 'b', 'c');
  blocks(f, 'a', 'b'); blocks(f, 'a', 'c');
  assert.equal((await startEpic(f)).reason, 'plan-started');
  f.tasks.find(task => task.id === 'c')!.automationReady = false;
  finishTicket(f, 'a'); await advance(f);
  assert.equal(plan(f).state, 'active');
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2'], 'the rest start and the unready ticket does not');
});

const parentOf = (f: ReturnType<typeof dispatchFixture>, parent: string, ...children: string[]) => {
  Object.assign(f.tasks.find(task => task.id === parent)!, { automationReady: false, holdReason: 'the children carry the work' });
  for (const child of children) f.relations.push({ sourceTaskId: parent, targetTaskId: child, relationType: 'subtask' });
};

test('a held parent with unfinished children does not block its Epic, and its children carry the work', async t => {
  const f = epicFixture(t, 'parent', 'a', 'b');
  parentOf(f, 'parent', 'a', 'b');
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.equal(readStatus(f.c, f.store).epics.find(row => row.id === 'epic')!.startBlock, null, 'the page shows the same answer');
  const started = await startEpic(f);
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  assert.deepEqual(titles(f), ['FIX-2', 'FIX-3'], 'the children start together and the parent does not');
  finishTicket(f, 'a'); finishTicket(f, 'b'); await advance(f);
  assert.deepEqual(titles(f), ['FIX-2', 'FIX-3'], 'a held parent never launches');
  assert.equal(plan(f).state, 'active', 'it stays open until the parent is closed');
  finishTicket(f, 'parent'); await advance(f);
  assert.equal(plan(f).state, 'done');
});

for (const [name, setup, reason, text] of [
  ['an archived Epic', f => { f.epics[0].archived = true; }, 'epic-archived', /archived/],
  ['an Epic with no unfinished members', f => { f.tasks[0].status = 'done'; f.tasks[1].status = 'cancelled'; }, 'epic-no-unfinished', /no unfinished/],
  ['an Epic with a member in a missing project', f => { foreign(f, 'other'); f.epics[0].members.push('other'); }, 'epic-project-not-included', /OTHER-7 \(OTHER\)/],
  ['an Epic with an outside blocker in a missing project', f => { foreign(f, 'other'); blocks(f, 'other', 'a'); }, 'epic-project-not-included', /OTHER-7 \(OTHER\)/],
  ['an Epic with restricted tickets', f => { f.epics[0].restrictedCount = 2; }, 'epic-restricted-tickets', /2 tickets/],
  ['an Epic with a member without automation readiness', f => { f.tasks[1].automationReady = false; }, 'epic-tickets-not-ready', /FIX-2 \(Agent work is not enabled in Kanvil\)/],
  ['an Epic with a member on hold', f => { f.tasks[1].holdReason = 'waiting on legal'; }, 'epic-tickets-not-ready', /FIX-2 \(Ticket is on hold: waiting on legal\)/],
  ['an Epic with a held parent whose children are finished', f => { f.tasks.push(f.task('child', 9, 'done')); parentOf(f, 'b', 'child'); }, 'epic-tickets-not-ready', /FIX-2/],
  ['an Epic with a held child under a held parent', f => { parentOf(f, 'b', 'a'); f.tasks[0].holdReason = 'waiting on legal'; }, 'epic-tickets-not-ready', /FIX-1 \(Ticket is on hold: waiting on legal\)/],
  ['an Epic with an outside blocker on hold', f => { f.tasks.push({ ...f.task('outsider', 9, 'todo'), holdReason: 'waiting on legal' }); blocks(f, 'outsider', 'a'); }, 'epic-tickets-not-ready', /FIX-9/],
] as [string, (f: ReturnType<typeof dispatchFixture>) => void, string, RegExp][]) test(`starting ${name} is refused with every override and creates no plan`, async t => {
  const f = epicFixture(t, 'a', 'b');
  setup(f);
  const refused = await startEpic(f, { overrideLimits: true });
  assert.equal(refused.reason, reason, JSON.stringify(refused));
  assert.match(refused.message, text);
  assert.equal(f.store.plans().length, 0);
  assert.equal(f.launches.length, 0);
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  const row = readStatus(f.c, f.store).epics.find(row => row.id === 'epic');
  if (row) assert.deepEqual([row.startBlock?.reason, row.startBlock?.message], [refused.reason, refused.message], 'the page and the start path share one answer');
});

test('an Epic with an active plan is refused, a finished ticket in a missing project blocks nothing, and status follows both', async t => {
  const f = epicFixture(t, 'a');
  foreign(f, 'other', 'done'); f.epics[0].members.push('other');
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  const open = readStatus(f.c, f.store).epics[0];
  assert.equal(open.startBlock, null);
  assert.deepEqual(open.tickets.map(ticket => [ticket.key, ticket.runnable, ticket.readiness?.ready, ticket.labels]), [['FIX-1', true, true, ['sf', 'med']]], 'the page filters Epic rows by these labels');
  assert.equal((await startEpic(f)).reason, 'plan-started');
  const refused = await startEpic(f);
  assert.equal(refused.reason, 'epic-already-running');
  assert.equal(f.store.plans().length, 1);
  const running = readStatus(f.c, f.store).epics[0];
  assert.deepEqual([running.startBlock?.reason, running.startBlock?.message], [refused.reason, refused.message]);
  assert.equal(running.planId, plan(f).id);
});

test('refreshing inventory invalidates open Epic details while keeping the unchanged projection', async t => {
  const f = epicFixture(t, 'a');
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  const before = readCachedStatus(f.c, f.store);
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  const after = readCachedStatus(f.c, f.store, before);
  assert.equal(after.status.epics, before.status.epics, 'the Epic list should reuse the unchanged projection');
  assert.equal(after.status.epicDetailsRevision, (before.status.epicDetailsRevision ?? 0) + 1,
    'the detail panel must refresh independently of the projection');
});

test('an Epic starts its members in a project with automatic work off', async t => {
  const f = epicFixture(t, 'a');
  setConfig(f, () => { f.c.projects.push({ ...f.c.projects[0], name: 'Paused', key: 'OFF', trackerProjectId: 'OFF', runtimeProjectId: 'OFF', enabled: false }); });
  f.tasks.push({ ...f.task('off', 3, 'todo'), projectId: 'OFF' }); f.epics[0].members.push('off');
  const started = await startEpic(f, { model: 'sol' });
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  assert.deepEqual(titles(f), ['FIX-1', 'OFF-3']);
});

test('a running Epic stays active and reports hidden tickets until none remain', async t => {
  const f = epicFixture(t, 'a');
  await startEpic(f);
  f.epics[0].restrictedCount = 1;
  finishTicket(f, 'a'); await advance(f);
  assert.equal(plan(f).state, 'active');
  assert.equal(plan(f).epic!.restrictedCount, 1);
  f.epics[0].restrictedCount = 0; await advance(f);
  assert.equal(plan(f).state, 'done');
});

for (const [name, leave] of [
  ['joins from a missing project', f => { foreign(f, 'late'); f.epics[0].members.push('late'); }],
] as [string, (f: ReturnType<typeof dispatchFixture>) => void][]) test(`a ticket that ${name} mid-run waits with its note while the rest of the Epic continues`, async t => {
  const f = epicFixture(t, 'a', 'dependent', 'free');
  blocks(f, 'a', 'free');
  await startEpic(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2']);
  leave(f);
  blocks(f, 'late', 'dependent');
  await advance(f);
  const ticket = plan(f).tickets.find(ticket => ticket.id === 'late')!;
  assert.equal(ticket.runnable, false);
  assert.equal(ticket.note, 'Its project is not included in the factory');
  finishTicket(f, 'a'); finishTicket(f, 'dependent'); await advance(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2', 'FIX-3'], 'other tickets continue');
  finishTicket(f, 'free'); await advance(f);
  assert.equal(plan(f).state, 'active', 'the Epic stays active until that ticket is finished elsewhere');
  finishTicket(f, 'late'); await advance(f);
  assert.equal(plan(f).state, 'done');
});

const automaticPass = (f: ReturnType<typeof dispatchFixture>) => cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'tickets' });
const heldReason = (f: ReturnType<typeof dispatchFixture>, key = 'FIX-1') => JSON.parse(f.store.get('upNext')!).held.find((row: any) => row.key === key)?.reason;
for (const held of [undefined, false, true]) test(`holdEpicTicketsUntilStarted ${held}: ${held ? 'an unstarted Epic waits but a named start works' : 'an unstarted Epic stays schedulable'}`, async t => {
  const f = epicFixture(t, 'a');
  f.tasks[0].epicId = 'epic';
  if (held !== undefined) setConfig(f, () => { (f.c as any).holdEpicTicketsUntilStarted = held; });
  await automaticPass(f);
  if (!held) { assert.deepEqual(titles(f), ['FIX-1']); return; }
  assert.equal(titles(f).includes('FIX-1'), false);
  assert.match(heldReason(f), /Waits for its Epic to start/);
  assert.equal((await f.run()).reason, 'dispatched', 'a named start is unaffected');
});

test('holding unstarted Epics leaves members of an archived Epic to ordinary scheduling', async t => {
  const f = epicFixture(t, 'a');
  f.tasks[0].epicId = 'epic'; f.epics[0].archived = true;
  setConfig(f, () => { (f.c as any).holdEpicTicketsUntilStarted = true; });
  await automaticPass(f);
  assert.deepEqual(titles(f), ['FIX-1'], 'an archived Epic can never start, so holding for it would strand the ticket');
});

for (const [name, holdBefore, holdAfter, archived, launched] of [
  ['the setting turns on', false, true, false, false],
  ['the ticket joins an unstarted Epic', true, true, false, false],
  ['the ticket joins an archived Epic', true, true, true, true],
  ['the setting stays off', false, false, false, true],
] as const) test(`an automatic pass on a prepared queue rechecks the unstarted-Epic hold when ${name}`, async t => {
  const f = epicFixture(t, 'a');
  f.epics[0].archived = archived;
  setConfig(f, () => { f.c.holdEpicTicketsUntilStarted = holdBefore; });
  await refreshInventory(f.c, f.store, f.t3, f.kanvil);
  assert.equal(JSON.parse(f.store.get('upNext')!).tickets[0].key, 'FIX-1', 'the queue was prepared before the change');
  f.tasks[0].epicId = 'epic';
  setConfig(f, () => { f.c.holdEpicTicketsUntilStarted = holdAfter; });
  await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'tickets', backgroundInventory: true });
  assert.equal(titles(f).includes('FIX-1'), launched);
});

for (const joined of [false, true]) test(`whatever the setting, a running Epic keeps a member ${joined ? 'that has not joined its plan yet' : 'from its plan'} out of automatic passes`, async t => {
  const f = epicFixture(t, 'a', 'b');
  const node = { id: 'a', key: 'FIX-1', title: 'Fixture', projectId: 'FIX', status: 'todo', priority: 'high', createdAt: '2026-01-01', difficulty: 'med' as const, runnable: true, blockedBy: [], done: false };
  if (joined) f.tasks[0].epicId = 'epic';
  f.store.savePlan({ id: 'running', createdAt: new Date().toISOString(), epic: { id: 'epic', title: 'Launch' }, tickets: joined ? [] : [node], model: 'sol', overrideLimits: [], state: 'active' });
  await automaticPass(f);
  assert.deepEqual(titles(f), ['FIX-2'], 'other tickets still start');
  assert.match(heldReason(f), /Runs with its Epic/);
});

// Plan readings through a real Kanvil client over a fetch that records each request. Queued runs are held, so a pass
// reads and saves the plan but launches nothing, and every request it makes is a plan reading.
const trackerPlan = async (t: test.TestContext, synchronized: boolean) => {
  const d = dispatchFixture(t);
  d.c.projects[0] = { ...d.c.projects[0], trackerProjectId: 'project', key: 'APP' };
  d.c.queue.enabled = false;
  const state = { members: ['a', 'b', 'open'], blocks: [] as [string, string][], gate: undefined as Promise<void> | undefined, held: 0 };
  const tickets = new Map<string, Record<string, any>>(['a', 'b', 'open', 'dep', 'late', 'x'].map((id, n) => [id, ticket({ id, key: `APP-${n + 1}`, number: n + 1, status: ['a', 'b'].includes(id) ? 'done' : 'todo' })]));
  const events: ReadableStreamDefaultController<Uint8Array>[] = [];
  let notifications = 0, cursor = 5;
  const f = fixture(t, async url => {
    const path = url.pathname.replace('/api/v1', '');
    if (path === '/checkpoint') return json({ cursor: '5' });
    if (path === '/events') return new Response(new ReadableStream<Uint8Array>({ start(c) { events.push(c); } }), { headers: { 'content-type': 'text/event-stream' } });
    if (path === '/workspaces/workspace/epics/epic/tickets') {
      if (state.gate) { state.held++; await state.gate; }
      return json({ items: state.members.map(id => tickets.get(id)), total: state.members.length, restrictedCount: 0 });
    }
    if (path === '/tickets/resolve') return json({ ticket: tickets.get(url.searchParams.get('ticketId')!) });
    if (path === '/projects/project/tickets' && url.searchParams.has('parentId')) return json({ items: [], total: 0 });
    const [, id, relations] = path.match(/^\/projects\/project\/tickets\/([^/]+)(\/relations)?$/) ?? [];
    if (relations) return json(state.blocks.filter(edge => edge.includes(id)).map(([sourceId, targetId]) => ({ sourceId, targetId, type: 'blocks' })));
    if (id) return json({ ticket: tickets.get(id), readiness: { ready: true, reasons: [] } });
    throw new Error(path);
  });
  const send = (event: string, data: Record<string, unknown>) => { const id = String(++cursor); events.at(-1)!.enqueue(new TextEncoder().encode(`event: ${event}\nid: ${id}\ndata: ${JSON.stringify({ id, ...data })}\n\n`)); };
  if (synchronized) {
    const abort = new AbortController(), stream = f.client.subscribe(() => notifications++, abort.signal);
    t.after(async () => { abort.abort(); await stream; });
    await until(() => events.length === 1); events[0].enqueue(new TextEncoder().encode('event: checkpoint\nid: 5\ndata: {"cursor":"5"}\n\n')); await until(() => notifications === 1);
    await f.client.ensureProjectStream('project'); // Connected long before any pass, as in service.
  }
  // A Kanvil change: the tracker's ticket moves to a new version and the feed reports it.
  const change = async (id: string, fields: Record<string, unknown>) => {
    const next = { ...tickets.get(id)!, ...fields, version: tickets.get(id)!.version + 1 };
    tickets.set(id, next);
    if (!synchronized) return;
    const seen = notifications; send('change', { projectId: 'project', ticketId: id, type: 'ticket.updated', data: { version: next.version } }); await until(() => notifications > seen);
  };
  const node = (id: string) => ({ id, key: tickets.get(id)!.key, title: 'Fixture', projectId: 'project', status: 'todo', priority: 'none', createdAt: '2026-01-01', difficulty: 'high' as const, runnable: true, blockedBy: [], done: false });
  d.store.savePlan({ id: 'plan', createdAt: new Date().toISOString(), epic: { id: 'epic', title: 'Launch', restrictedCount: 0 }, tickets: ['a', 'b', 'open'].map(node), model: 'auto', overrideLimits: [], state: 'active' });
  const instances = new Map([['codex', 'codex'], ['claudeAgent', 'claudeAgent']]);
  // Both provider lanes, as one chains wake runs them, and the requests they made.
  const lanes = async () => {
    const before = f.calls.length;
    await Promise.all(['codex', 'claudeAgent'].map(driver => runPlans(d.c, d.store, d.t3, f.client, instances, [], undefined, driver)));
    return f.calls.slice(before);
  };
  const stored = () => d.store.plan('plan')!, done = () => Object.fromEntries(stored().tickets.map(ticket => [ticket.id, ticket.done]));
  return { d, f, state, tickets, change, lanes, stored, done, send, notifications: () => notifications };
};

test('a synchronized chains pass reads each plan once per Kanvil change, shared by both lanes, and nothing after a T3 change', async t => {
  const p = await trackerPlan(t, true);
  const once = (requests: string[]) => assert.deepEqual(requests.filter((path, n) => requests.indexOf(path) !== n), [], 'two lanes make the requests of one reading');
  once(await p.lanes());
  assert.deepEqual(p.done(), { a: true, b: true, open: false });
  assert.deepEqual(await p.lanes(), [], 'nothing in Kanvil changed, so a pass woken by T3 makes no request');
  p.tickets.set('dep', { ...p.tickets.get('dep')! }); p.state.blocks.push(['dep', 'open']); await p.change('open', {});
  once(await p.lanes());
  assert.deepEqual(p.stored().tickets.find(ticket => ticket.id === 'open')!.blockedBy, ['dep'], 'a new blocker joins on the next pass');
  assert.equal(p.stored().tickets.find(ticket => ticket.id === 'dep')!.outside, true);
  // The client reads the joining ticket first, so the feed reports a version it already holds and revision stays.
  p.state.members.push('late'); p.tickets.set('late', { ...p.tickets.get('late')!, epicId: 'epic', version: 2 });
  await p.f.client.task('late', 'project');
  const revision = p.f.client.revision, seen = p.notifications();
  p.send('change', { projectId: 'project', ticketId: 'late', type: 'ticket.updated', data: { version: 2 } });
  await until(() => p.notifications() > seen);
  assert.equal(p.f.client.revision, revision);
  once(await p.lanes());
  assert.ok(p.stored().tickets.some(ticket => ticket.id === 'late'), 'a ticket that joins the Epic is in the plan by the next pass');
  // The client reads the new parent first too: the parent's blockers still reach the plan.
  p.state.blocks.push(['x', 'b']); p.tickets.set('open', { ...p.tickets.get('open')!, parentId: 'b', version: p.tickets.get('open')!.version + 1 });
  await p.f.client.task('open', 'project');
  const before = p.notifications();
  p.send('change', { projectId: 'project', ticketId: 'open', type: 'ticket.updated', data: { version: p.tickets.get('open')!.version } });
  await until(() => p.notifications() > before);
  once(await p.lanes());
  assert.ok(p.stored().tickets.find(ticket => ticket.id === 'open')!.blockedBy.includes('x'), 'a new parent\'s blocker joins on the next pass');
  await p.change('a', { status: 'todo' });
  once(await p.lanes());
  assert.equal(p.done().a, false, 'a reopened ticket is unfinished again');
  assert.deepEqual(await p.lanes(), []);
  await p.change('dep', { status: 'in_review' });
  await p.lanes();
  assert.equal(p.done().dep, false);
  p.d.c.projects[0].doneStatuses = ['done', 'in_review'];
  await p.lanes();
  assert.ok(!p.stored().tickets.some(ticket => ticket.id === 'dep'), 'a configuration change takes effect without a Kanvil change: the finished outside blocker leaves');
  for (const id of ['a', 'open', 'dep', 'late', 'x']) await p.change(id, { status: 'done' });
  await p.lanes();
  assert.equal(p.stored().state, 'done', 'the plan finishes once every ticket is done');
});

test('without a synchronized feed every pass reads its plan fresh, a ticket once, and the plan still finishes', async t => {
  const p = await trackerPlan(t, false);
  for (let pass = 0; pass < 2; pass++) {
    const requests = await p.lanes();
    assert.equal(requests.filter(path => path === '/api/v1/projects/project/tickets/open').length, 2, 'each lane reads the open ticket once, its relations included');
    assert.equal(requests.filter(path => path === '/api/v1/projects/project/tickets/open/relations').length, 2);
  }
  await p.change('open', { status: 'done' });
  await p.lanes();
  assert.equal(p.stored().state, 'done');
});

test('a plan re-ordered, given new overrides or cancelled during a shared reading is not written back with its old state', async t => {
  const p = await trackerPlan(t, true);
  p.d.store.savePlan({ ...p.stored(), id: 'other', tickets: [] });
  const hold = async (during: () => void) => {
    const gate = deferred(); p.state.gate = gate.promise; p.state.held = 0;
    await p.change('open', {});
    const pass = p.lanes();
    await until(() => p.state.held > 0);
    during(); p.state.gate = undefined; gate.resolve(); await pass;
  };
  await hold(() => { setPlanOverrides(p.d.store, 'plan', ['labels']); orderPlans(p.d.store, ['other', 'plan']); });
  assert.deepEqual(p.stored().overrideLimits, ['labels']);
  assert.deepEqual(JSON.parse(p.d.store.get('planOrder')!), ['other', 'plan']);
  await hold(() => cancelPlan(p.d.store, 'plan'));
  assert.equal(p.stored().state, 'cancelled');
});

// Owns the durable manual-run contract; chains above own dependency ordering and override propagation.
for (const gate of ['label', 'provider', 'reserve', 'idle'] as const) for (const named of [true, false]) test(`limit-blocked manual run queues and resumes: ${gate}, ${named ? 'named' : 'next'}`, async t => {
  const f = dispatchFixture(t);
  const claude = gate === 'idle' || gate === 'reserve';
  if (claude) {
    f.c.models[0].model = { instanceId: 'claudeAgent', model: 'fixture-claude', options: [] };
    t.mock.method(f.t3, 'providers', async () => [f.provider('claudeAgent')]);
  }
  let held = true;
  t.mock.method(f.t3, 'provider', async (id: string) => {
    const provider = f.provider(id);
    if (gate === 'reserve' && held) provider.usageLimits.windows[0].usedPercent = 40;
    return provider;
  });
  t.mock.method(f.t3, 'detail', async () => ({ messages: [], responses: [] }));
  if (gate === 'idle') f.threads.push(v2Thread({ id: 'personal', projectId: 'FIX', title: 'Personal work', providerInstanceId: 'claudeAgent', modelSelection: f.c.models[0].model, status: 'running', activeRunId: 'run', latestRunCompletedAt: null, updatedAt: '2020-01-01T00:00:00Z', latestUserMessageAt: '2020-01-01T00:00:00Z' }));
  setConfig(f, () => {
    f.c.enabled = false;
    if (gate === 'label') f.c.projects[0].labelLimits = { med: 0 };
    if (gate === 'provider') f.c.concurrency.codex = 0;
    if (gate === 'reserve') f.c.quota.claude.fiveHour.minRemainingPercent = 80;
  });
  const choices = { manual: true, ...(named ? { ticket: 'FIX-1' } : {}), model: named ? 'sol' : 'auto', overrideLimits: [] as ('idle' | 'reserve' | 'labels' | 'providers')[] };
  const result = await cycle(f.c, f.store, choices, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started', JSON.stringify(result));
  assert.equal(f.launches.length, 0);
  const plan = f.store.plan(result.planId as string)!;
  assert.equal(plan.target?.key, 'FIX-1');
  assert.deepEqual(plan.overrideLimits, []);
  assert.equal(plan.model, choices.model);
  assert.ok(plan.target?.note, 'the queued row explains its admission hold');
  const restored = new Store(f.c.stateDir);
  try {
    assert.deepEqual(restored.plan(plan.id), plan, 'the request survives reopening the state store');
    await runPlans(f.c, restored, f.t3, f.kanvil, new Map([[claude ? 'claudeAgent' : 'codex', claude ? 'claudeAgent' : 'codex']]), projectRuns(f.threads));
    assert.equal(f.launches.length, 0, 'retry retains every unchecked override');
    held = false; f.threads.splice(0);
    if (gate === 'idle') { t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); t.mock.timers.tick((f.c.idleMinutes + 1) * 60_000); }
    setConfig(f, () => { f.c.projects[0].labelLimits = {}; f.c.concurrency.codex = 1; });
    await runPlans(f.c, restored, f.t3, f.kanvil, new Map([[claude ? 'claudeAgent' : 'codex', claude ? 'claudeAgent' : 'codex']]), projectRuns(f.threads));
    assert.equal(f.launches.length, 1, 'the queued ticket starts once the gate clears, even with automation paused');
    await runPlans(f.c, restored, f.t3, f.kanvil, new Map([[claude ? 'claudeAgent' : 'codex', claude ? 'claudeAgent' : 'codex']]), projectRuns(f.threads));
    assert.equal(f.launches.length, 1, 'a settled queued run cannot launch twice');
  } finally { restored.close(); }
});

test('queued automatic selection tries every available model and keeps a forced provider', async t => {
  const f = dispatchFixture(t);
  f.c.models.unshift({ ...structuredClone(f.c.models[0]), id: 'first', model: { instanceId: 'other-codex', model: 'fixture-sol', options: [] } });
  t.mock.method(f.t3, 'providers', async () => [f.provider(), { ...f.provider(), instanceId: 'other-codex' }]);
  t.mock.method(f.t3, 'provider', async (id: string) => {
    const provider = { ...f.provider(), instanceId: id };
    provider.usageLimits.windows[0].usedPercent = id === 'codex' ? 0 : 100;
    return provider;
  });
  setConfig(f, () => { f.c.concurrency.codex = 0; f.c.enabled = false; });
  const result = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', provider: 'codex', model: 'auto', overrideLimits: ['idle'] }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started');
  assert.equal(f.store.plan(result.planId as string)?.provider, 'codex');
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await runPlans(f.c, f.store, f.t3, f.kanvil, new Map([['codex', 'codex'], ['other-codex', 'codex']]), [], undefined, 'codex');
  assert.equal(f.launches.length, 1, JSON.stringify(f.store.plan(result.planId as string)));
  assert.equal((f.launches[0] as any).modelSelection.instanceId, 'codex');
});

test('the owner\'s order decides which queued run gets the free slot', async t => {
  const f = dispatchFixture(t);
  f.tasks.push(f.task('second', 3, 'todo'));
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  const queue = async (ticket: string) => (await cycle(f.c, f.store, { manual: true, ticket, model: 'sol', overrideLimits: [] }, { runtime: f.t3, tracker: f.kanvil })).planId as string;
  const first = await queue('FIX-1'), second = await queue('FIX-3');
  assert.deepEqual(f.store.plans().map(plan => plan.id), [first, second], 'runs wait in the order they were queued');
  assert.deepEqual(orderPlans(f.store, ['gone', second]).order, [second, first], 'an ID that is not active is dropped and a plan left out keeps its place after the named ones');
  assert.deepEqual(f.store.plans().map(plan => plan.id), [second, first]);
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await runPlans(f.c, f.store, f.t3, f.kanvil, new Map([['codex', 'codex']]), projectRuns(f.threads));
  assert.deepEqual(f.launches.map((l: any) => l.title), ['Factory: FIX-3'], 'the run moved to the top takes the one free slot');
});

test('queued ownership deduplicates concurrent requests, holds unnamed scheduling, and releases on cancellation', async t => {
  const f = dispatchFixture(t);
  setConfig(f, () => { f.c.projects[0].labelLimits = { med: 0 }; });
  const options = { manual: true, ticket: 'FIX-1', model: 'sol', overrideLimits: ['idle'] as 'idle'[] };
  const results = await Promise.all([cycle(f.c, f.store, options, { runtime: f.t3, tracker: f.kanvil }), cycle(f.c, f.store, options, { runtime: f.t3, tracker: f.kanvil })]);
  assert.equal(results[0].reason, 'plan-started');
  assert.equal(results[1].planId, results[0].planId);
  assert.equal(f.store.plans().length, 1);
  setConfig(f, () => { f.c.projects[0].labelLimits = {}; });
  f.store.set('discoveryAfter:FIX', String(Date.now() + 3_600_000));
  await cycle(f.c, f.store, {}, { runtime: f.t3, tracker: f.kanvil, workKind: 'tickets' });
  assert.equal(f.launches.length, 0, 'unnamed automation leaves the saved request its model and override choices');
  cancelPlan(f.store, results[0].planId as string);
  await advance(f);
  assert.equal(f.launches.length, 0, 'cancelled requests never resume');
  assert.equal((await cycle(f.c, f.store, options, { runtime: f.t3, tracker: f.kanvil })).reason, 'dispatched', 'cancelling releases the ticket for a new manual start');
});

for (const invalid of ['unready', 'difficulty', 'owned', 'dry-run'] as const) test(`a limit hold never queues an unsafe request: ${invalid}`, async t => {
  const f = dispatchFixture(t);
  if (invalid === 'unready') f.tasks[0].automationReady = false;
  if (invalid === 'difficulty') f.c.models[0].maxDifficulty = 'low';
  if (invalid === 'owned') {
    assert.equal((await f.run()).reason, 'dispatched');
  }
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', model: 'sol', dryRun: invalid === 'dry-run' }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(f.store.plans().length, 0);
});

for (const model of ['sol', 'auto']) for (const providerLimit of ['off', 'full', 'open'] as const) test(`exhausted allowance remains a refusal with provider ${providerLimit}: ${model}`, async t => {
  const f = dispatchFixture(t);
  let ticket = 'FIX-1';
  if (providerLimit === 'full') {
    assert.equal((await f.run()).reason, 'dispatched');
    f.tasks.push(f.task('waiting', 3, 'todo')); ticket = 'FIX-3';
  }
  setConfig(f, () => { f.c.concurrency.codex = providerLimit === 'off' ? 0 : 1; });
  t.mock.method(f.t3, 'provider', async () => { const provider = f.provider(); provider.usageLimits.windows[0].usedPercent = 100; return provider; });
  const result = await cycle(f.c, f.store, { manual: true, ticket, model, overrideLimits: [] }, { runtime: f.t3, tracker: f.kanvil });
  assert.notEqual(result.reason, 'plan-started', 'a provider hold cannot turn exhausted hard allowance into future launch intent');
  assert.equal(f.store.plans().length, 0);
});

test('a queued automatic run selects from the ticket current difficulty after reclassification', async t => {
  const f = dispatchFixture(t);
  f.c.models[0].maxDifficulty = 'med';
  f.c.models.push({ ...structuredClone(f.c.models[0]), id: 'high', maxDifficulty: 'high', model: { instanceId: 'codex', model: 'fixture-high', options: [] } });
  t.mock.method(f.t3, 'provider', async () => { const provider = f.provider(); provider.models.push({ slug: 'fixture-high' }); return provider; });
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  const result = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', model: 'auto', overrideLimits: [] }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(result.reason, 'plan-started');
  f.tasks[0].difficulty = 'high';
  f.tasks[0].labels = [{ name: 'sf' }, { name: 'high' }];
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  await advance(f);
  assert.equal(f.launches.length, 1, 'a preset that no longer fits cannot starve a compatible preset');
  assert.equal((f.launches[0] as any).modelSelection.model, 'fixture-high');
});

test('a cancelled blocker never joins or stalls a chain, and an existing active chain clears its cancelled prerequisite', async t => {
  const f = dispatchFixture(t);
  f.tasks[1].status = 'todo'; // FIX-2 blocks FIX-1
  f.tasks.push(f.task('gone', 3, 'cancelled')); // FIX-3 is cancelled and blocks FIX-2
  blocks(f, 'gone', 'blocker');
  const started = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-1', chain: 'all', model: 'auto', overrideLimits: true }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(started.reason, 'plan-started', JSON.stringify(started));
  const created = f.store.plan(started.planId as string)!;
  assert.equal(created.tickets.some(ticket => ticket.id === 'gone'), false, 'a cancelled transitive blocker never joins the chain');
  assert.deepEqual(titles(f), ['FIX-2'], 'the direct blocker starts without waiting on the cancelled ticket');
  finishTicket(f, 'blocker');
  await advance(f);
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2'], 'the target runs once its real blocker finishes');
  finishTicket(f, 'root');
  await advance(f);
  assert.equal(f.store.plan(created.id)!.state, 'done');

  // Directly dispatching a cancelled ticket itself is still refused.
  const direct = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-3', model: 'auto', overrideLimits: true }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(direct.reason, 'no-eligible-ticket');
  assert.match(String((direct.skipped as { reason: string }[])?.[0]?.reason ?? ''), /cancelled/);

  // An already-saved active chain holding a cancelled ticket recovers on refresh and unblocks its target.
  f.tasks.push(f.task('next', 4, 'todo'));
  f.store.savePlan({
    id: 'saved-cancelled-chain', createdAt: new Date().toISOString(), model: 'auto', overrideLimits: [], state: 'active',
    target: { id: 'next', key: 'FIX-4', title: 'Work 4', projectId: 'FIX', status: 'todo', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: ['blocker'], done: false },
    tickets: [
      { id: 'blocker', key: 'FIX-2', title: 'Work 2', projectId: 'FIX', status: 'done', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: ['gone'], done: true },
      { id: 'gone', key: 'FIX-3', title: 'Work 3', projectId: 'FIX', status: 'cancelled', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'low', automationReady: true, runnable: true, blockedBy: [], done: false, launchBlock: { reason: 'Ticket is cancelled; it must be in todo' }, note: 'Ticket is cancelled; it must be in todo' },
    ],
  });
  await advance(f);
  const recovered = f.store.plan('saved-cancelled-chain')!;
  const gone = recovered.tickets.find(ticket => ticket.id === 'gone')!;
  assert.equal(gone.done, true, 'refresh marks the cancelled ticket done');
  assert.equal(gone.note, undefined, 'refresh clears the stale cancelled launch note');
  assert.deepEqual(titles(f), ['FIX-1', 'FIX-2', 'FIX-4'], 'the chain target launches once its cancelled prerequisite clears');
});

test('dismissing a ticket from an active plan skips it, unblocks dependents, survives Epic refreshes and concurrent passes, and guards open runs', async t => {
  const f = epicFixture(t, 'a', 'b', 'c');
  blocks(f, 'a', 'b');
  f.tasks.find(task => task.id === 'c')!.status = 'todo';
  assert.equal((await startEpic(f)).reason, 'plan-started');
  // FIX-1 (a) and FIX-3 (c) launched; FIX-2 (b) waits on a.
  assert.throws(() => dismissPlanTicket(f.store, plan(f).id, 'a'), /open factory run/, 'cannot dismiss a ticket with an active run');
  // Park FIX-2 in_progress after FIX-1 finishes, so FIX-2 becomes blocked in the Epic.
  finishTicket(f, 'a'); finishTicket(f, 'c');
  f.tasks.find(task => task.id === 'b')!.status = 'in_progress';
  await advance(f);
  assert.equal(plan(f).state, 'active');
  assert.match(plan(f).tickets.find(ticket => ticket.id === 'b')!.launchBlock?.reason ?? '', /in_progress/);
  // Dismissing the blocked member finishes the Epic when all other members are done, and records a journal event.
  const doneResult = dismissPlanTicket(f.store, plan(f).id, 'b');
  assert.equal(doneResult.state, 'done');
  assert.deepEqual(doneResult.dismissed, ['b']);
  assert.equal(f.store.plan(plan(f).id)!.state, 'done');
  assert.ok(f.store.events().some(e => e.kind === 'plan.ticket.dismissed' && e.text.includes('FIX-2')), 'dismissal is journaled');

  // Survival across Epic refresh and concurrent runPlans: add a new Epic with one held and one runnable ticket.
  f.tasks.push(f.task('d', 4, 'todo'), f.task('e', 5, 'todo'));
  f.epics.push({ id: 'epic-2', title: 'Second', archived: false, members: ['d', 'e'], restrictedCount: 0 });
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  const started2 = await cycle(f.c, f.store, { manual: true, epic: 'epic-2', model: 'auto', overrideLimits: [] }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(started2.reason, 'plan-started');
  const p2Id = started2.planId as string;
  // Dismiss 'e' mid-pass while runPlans is waiting on a read; it must not be overwritten or launched.
  const gate = deferred();
  let dismissedDuringRead = false;
  f.hooks.epics = async () => {
    if (!dismissedDuringRead) {
      dismissedDuringRead = true;
      dismissPlanTicket(f.store, p2Id, 'e');
      await gate.promise;
    }
  };
  finishTicket(f, 'd');
  const pass = advance(f);
  gate.resolve();
  await pass;
  f.hooks.epics = async () => {};
  const p2 = f.store.plan(p2Id)!;
  assert.deepEqual(p2.dismissed, ['e'], 'concurrent runPlans preserves the dismissal');
  assert.equal(p2.state, 'done', 'the Epic finishes once its remaining non-dismissed ticket is done');
  assert.equal(titles(f).includes('FIX-5'), false, 'the dismissed ticket never launches');

  // Dismissing a single-ticket queued run's target cancels the queued plan without logging it as dispatched.
  f.tasks.push(f.task('q', 6, 'todo'));
  setConfig(f, () => { f.c.concurrency.codex = 0; });
  const queued = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-6', model: 'sol', overrideLimits: [] }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(queued.reason, 'plan-started');
  const qResult = dismissPlanTicket(f.store, queued.planId as string, 'q');
  assert.equal(qResult.state, 'cancelled');
  assert.equal(f.store.plan(queued.planId as string)!.state, 'cancelled');

  // Dismissing a ticket during dispatchOne's final validation aborts before launch.
  f.tasks.push(f.task('late', 7, 'todo'));
  setConfig(f, () => { f.c.concurrency.codex = 1; });
  f.store.savePlan({
    id: 'abort-chain', createdAt: new Date().toISOString(), model: 'sol', overrideLimits: ['idle', 'reserve', 'labels', 'providers'], state: 'active',
    target: { id: 'late', key: 'FIX-7', title: 'Work 7', projectId: 'FIX', status: 'todo', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: [], done: false },
    tickets: [],
  });
  let aborted = false;
  f.hooks.quota = async refresh => { if (refresh && !aborted) { dismissPlanTicket(f.store, 'abort-chain', 'late'); aborted = true; } };
  const abortResults = await advance(f);
  assert.equal(aborted, true);
  assert.equal(abortResults[0].reason, 'plan-ticket-dismissed-before-dispatch');
  assert.equal(titles(f).includes('FIX-7'), false);
  f.hooks.quota = async () => {};

  // Dismissing a direct unfinished blocker unblocks its dependent inside that plan through inventory and final checks,
  // while leaving unrelated plans and standalone starts blocked by that prerequisite.
  f.tasks.push(f.task('direct-blocker', 8, 'in_progress'), f.task('dependent', 9, 'todo'), f.task('other-dependent', 10, 'todo'));
  blocks(f, 'direct-blocker', 'dependent');
  blocks(f, 'direct-blocker', 'other-dependent');
  f.store.savePlan({
    id: 'bypass-chain', createdAt: new Date().toISOString(), model: 'sol', overrideLimits: ['idle', 'reserve', 'labels', 'providers'], state: 'active',
    target: { id: 'dependent', key: 'FIX-9', title: 'Work 9', projectId: 'FIX', status: 'todo', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: ['direct-blocker'], done: false },
    tickets: [
      { id: 'direct-blocker', key: 'FIX-8', title: 'Work 8', projectId: 'FIX', status: 'in_progress', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: [], done: false, launchBlock: { reason: 'Ticket is in_progress; it must be in todo' } },
    ],
  });
  f.store.savePlan({
    id: 'unrelated-chain', createdAt: new Date().toISOString(), model: 'sol', overrideLimits: ['idle', 'reserve', 'labels', 'providers'], state: 'active',
    target: { id: 'other-dependent', key: 'FIX-10', title: 'Work 10', projectId: 'FIX', status: 'todo', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: ['direct-blocker'], done: false },
    tickets: [
      { id: 'direct-blocker', key: 'FIX-8', title: 'Work 8', projectId: 'FIX', status: 'in_progress', priority: 'medium', createdAt: '2026-01-01T00:00:00Z', difficulty: 'med', automationReady: true, runnable: true, blockedBy: [], done: false, launchBlock: { reason: 'Ticket is in_progress; it must be in todo' } },
    ],
  });
  dismissPlanTicket(f.store, 'bypass-chain', 'direct-blocker');
  setConfig(f, () => { f.c.concurrency.codex = 2; });
  await advance(f);
  assert.equal(titles(f).includes('FIX-9'), true, 'the dependent launches once its blocker is dismissed in its own plan');
  assert.equal(titles(f).includes('FIX-10'), false, 'dismissing in one plan never unblocks an unrelated plan');
  const standalone = await cycle(f.c, f.store, { manual: true, ticket: 'FIX-10', model: 'sol', overrideLimits: true }, { runtime: f.t3, tracker: f.kanvil });
  assert.equal(standalone.reason, 'blocked-ticket-plan-required', 'a standalone dispatch still sees the unfinished blocker');
});
