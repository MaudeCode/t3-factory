import { mockTracker } from './tracker-fixture.ts';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { T3 } from '../src/t3/clients.ts';
import { Kanvil } from '../src/kanvil.ts';
import type { Ticket, Tracker } from '../src/tracker.ts';
import { Store } from '../src/store.ts';
import { cycle, reconcile } from '../src/scheduler.ts';
import { FactoryService } from '../src/service.ts';
import type { Thread } from '../src/t3/run.ts';
import { projectRuns, v2Thread } from './v2-fixture.ts';
import { createTempGitRepo, createTestConfig, installFakeGh, installTestConfig, onCleanup, quotaWindows } from './test-env.ts';

export * from './test-env.ts';

export const deferred = <T = void>() => Promise.withResolvers<T>();
export function mockLaunchConnection(t: TestContext, target: T3 = T3.prototype) {
  if (!('prepareLaunch' in target)) return;
  t.mock.method(target, 'prepareLaunch', async function(this: T3) { return { check: () => {}, launch: (command: unknown) => this.launch(command), close: async () => {} }; });
}
// Shared synthetic dispatch setup for read ordering, freshness, failures, and quota probes.
// `liveT3` makes the T3 client keep live views over a socket the caller fakes (test/rpc-fixture.ts); its reads stay mocked.
export function dispatchFixture(t: TestContext, options: { liveT3?: boolean } = {}) {
  const beforeClose: (() => void | Promise<void>)[] = [];
  const { dir, repo } = createTempGitRepo(t);
  writeFileSync(join(dir, 'prs'), '[]');
  installFakeGh(t, dir, `#!/bin/sh\ncat '${join(dir, 'prs')}'\n`);
  const c = createTestConfig(dir, repo, { enabled: true, idleMinutes: 1,
    models: [{ id: 'sol', name: 'Sol', model: { instanceId: 'codex', model: 'fixture-sol' }, automatic: true, maxDifficulty: 'high' }] });
  installTestConfig(t, dir, c);
  const task = (id: string, number: number, status = 'done'): Ticket => ({ id, number, projectId: 'FIX', title: 'Fixture', priority: 'high', status, createdAt: '2026-01-01', labels: [{ name: 'sf' }, { name: 'med' }] });
  const tasks = [task('root', 1, 'todo'), task('blocker', 2)];
  const relations = [{ sourceTaskId: 'blocker', targetTaskId: 'root', relationType: 'blocks' }];
  const threads: Thread[] = [], calls: string[] = [], launches: unknown[] = [];
  const store = new Store(c.stateDir), t3 = new T3(c.runtime, { persistent: options.liveT3 }), kanvil = new Kanvil(c.tracker);
  onCleanup(t, () => store.close());
  onCleanup(t, async () => { for (const close of beforeClose) await close(); });
  if (options.liveT3) { writeFileSync(c.runtime.credentialFile, JSON.stringify({ token: 'fixture-token' })); t.mock.method(t3, 'socketUrl', async () => 'ws://fixture'); beforeClose.push(() => t3.close()); }
  mockLaunchConnection(t, t3);
  const hooks = {
    shell: async (_final: boolean) => {}, providers: async () => {},
    quota: async (_refresh: boolean) => {}, read: async (_name: string, _id: string, _final: boolean) => {},
    epics: async () => {},
  };
  const epics: { id: string; title: string; archived: boolean; members: string[]; restrictedCount: number }[] = [];
  let shellReads = 0, labelReads = 0;
  let final = false;
  t.mock.method(t3, 'shell', async () => { const isFinal = ++shellReads > 1; if (isFinal) final = true; calls.push(`shell:${isFinal}`); await hooks.shell(isFinal); return { threads: [...threads], projects: c.projects.map(p => ({ id: p.runtimeProjectId, title: p.name, workspaceRoot: p.repoPath })) }; });
  const provider = (instanceId = 'codex') => ({ instanceId, driver: instanceId, status: 'ready', installed: true, enabled: true, models: instanceId === 'codex' ? [{ slug: 'fixture-sol' }, { slug: 'fixture-astra' }] : [{ slug: instanceId === 'antigravity' ? 'gemini-4-neon' : 'fixture-claude' }], usageLimits: quotaWindows({ driver: instanceId }) });
  t.mock.method(t3, 'providers', async () => { calls.push('providers'); await hooks.providers(); return [provider()]; });
  t.mock.method(t3, 'provider', async (_id: string, refresh: boolean) => { calls.push(`quota:${refresh}`); await hooks.quota(refresh); return provider(); });
  t.mock.method(t3, 'launch', async (command: unknown) => { assert.equal(store.jobs().find(job => job.threadId === (command as { threadId: string }).threadId)?.state, 'dispatching', 'durable ownership precedes launch'); launches.push(command); return {}; });
  mockTracker(t, kanvil, async (name: string, args: Record<string, unknown>) => {
    const id = String(args.taskId ?? '');
    const isFinal = name === 'labels' ? ++labelReads > 1 : final;
    calls.push(`${name}:${id}:${isFinal}`); await hooks.read(name, id, isFinal);
    if (name === 'labels') return tasks.flatMap(t => t.labels!.map(l => ({ ...l, taskId: t.id, workspaceId: 'workspace' })));
    if (name === 'tickets') return { data: { workspaceId: 'workspace', columns: [{ tasks: structuredClone(tasks.filter(t => t.projectId === args.projectId && (!args.status || t.status === args.status))) }] }, pagination: { totalPages: 1, total: tasks.length } };
    if (name === 'ticket') { const { labels, ...found } = tasks.find(t => t.id === id)!; return structuredClone(found); }
    if (name === 'relations') return structuredClone(relations.filter(r => r.sourceTaskId === id || r.targetTaskId === id));
    if (name === 'columns') return [{ slug: 'done', isFinal: true }];
    throw new Error(name);
  });
  if ('epics' in kanvil) {
    t.mock.method(kanvil as any, 'epics', async () => { await hooks.epics(); return epics.map(({ id, title, archived }) => ({ id, workspaceId: 'workspace', title, archived })); });
    t.mock.method(kanvil as any, 'epicTickets', async (id: string) => {
      await hooks.epics();
      const epic = epics.find(epic => epic.id === id)!;
      return { tickets: await Promise.all(epic.members.map(member => kanvil.task(member))), restrictedCount: epic.restrictedCount };
    });
  }
  return { c, dir, store, t3, kanvil, calls, hooks, tasks, task, relations, threads, launches, provider, beforeClose, epics,
    run: (model = 'sol', manual = true) => cycle(c, store, manual ? { manual: true, model, ticket: 'FIX-1' } : {}, { runtime: t3, tracker: kanvil }),
  };
}

export function serviceFixture(t: TestContext, options: { liveT3?: boolean; openTracker?: () => Tracker } = {}) {
  const f = dispatchFixture(t, options), service = new FactoryService(process.env.FORGE_CONFIG!, { openTracker: options.openTracker }), internal = service as any;
  // A supplied tracker is opened by the service itself; otherwise the fixture's connected client stands in.
  Object.assign(internal, { store: f.store, stateDir: f.c.stateDir, runtime: f.t3, ...options.openTracker ? {} : { tracker: Promise.resolve(f.kanvil) }, runtimeSettings: JSON.stringify(f.c.runtime), trackerSettings: JSON.stringify(f.c.tracker) });
  for (const method of ['scheduleCleanup', 'scheduleCollection', 'scheduleInventory']) t.mock.method(internal, method, () => {});
  f.beforeClose.push(async () => {
    if ('idle' in internal) await service.stop();
    else { internal.stopped = true; clearTimeout(internal.timer); await internal.queue; }
  });
  return { ...f, service, internal };
}

// Real failed shell turns and provider snapshots, with no live provider or thread mutations.
export function providerFailureFixture(t: TestContext) {
  const f = dispatchFixture(t);
  const provider = { ...f.provider(), auth: { status: 'unauthenticated' }, checkedAt: '2026-01-01T00:00:00Z' };
  t.mock.method(f.t3, 'providers', async () => [provider]);
  t.mock.method(f.t3, 'detail', async () => ({ messages: [], responses: [] }));
  const dispatch = t.mock.method(f.t3, 'dispatch', async () => ({}));
  function fail(number: number, lastError = 'Provider request failed') {
    const id = 'job-' + number, threadId = 'thread-' + number, taskId = 'task-' + number;
    f.tasks.push(f.task(taskId, number, 'in_progress'));
    f.threads.push(v2Thread({ id: threadId, providerInstanceId: 'codex', modelSelection: f.c.models[0].model,
      branch: 'feat/example', status: 'failed', latestRunId: 'turn-' + number, lastError }));
    f.store.save({ id, kind: 'ticket', projectId: 'FIX', taskId, ticketKey: 'FIX-' + number, threadId, messageId: 'initial',
      providerDriver: 'codex', modelSelection: f.c.models[0].model, createdAt: provider.checkedAt, state: 'running',
      reason: 'Running', lastPersonalActivity: null, reportPath: join(f.dir, id + '.json'), prUrls: [], completedAt: null });
    return f.store.job(id)!;
  }
  return { ...f, failedProvider: provider, dispatch, fail,
    tick: () => reconcile(f.c, f.store, f.t3, f.kanvil, projectRuns([...f.threads])) };
}
