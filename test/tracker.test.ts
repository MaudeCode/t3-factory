import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dispatchFixture, serviceFixture } from './dispatch-fixture.ts';
import { configSchema, loadConfig } from '../src/config.ts';
import { saveSettings } from '../src/settings.ts';
import { cycle, dismissDeletedJob } from '../src/scheduler.ts';
import type { Tracker } from '../src/tracker.ts';

// Kanvil stays behind src/kanvil.ts: no other source file names its client, error, schema or record type.
test('only the Kanvil module imports Kanvil, its error, its schema or its record type', () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url)), forbidden = new Set(['Kanvil', 'KanvilTaskNotFound', 'taskSchema', 'Task']);
  const offenders = readdirSync(src).filter(file => file.endsWith('.ts') && file !== 'kanvil.ts').flatMap(file =>
    [...readFileSync(src + file, 'utf8').matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'([^']+)'/g)].flatMap(([, names]) =>
      names.split(',').map(name => name.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(name => forbidden.has(name)).map(name => `${file}: ${name}`)));
  assert.deepEqual(offenders, []);
});

test('an unmodified config naming Kanvil directly loads as the tracker config', () => {
  const legacy = loadConfig(fileURLToPath(new URL('./fixtures/legacy-config.jsonc', import.meta.url)));
  assert.deepEqual(legacy.tracker, { kind: 'kanvil', url: 'https://kanvil.example.com', workspaceId: 'YOUR_WORKSPACE_ID' });
  assert.equal(legacy.projects[0].trackerProjectId, 'YOUR_KANVIL_PROJECT_ID');
  assert.equal('kanvil' in legacy, false);
  const current = loadConfig(fileURLToPath(new URL('../config.example.jsonc', import.meta.url)));
  assert.deepEqual({ ...legacy, projects: legacy.projects.map(p => ({ ...p, trackerProjectId: 'id' })) }, { ...current, projects: current.projects.map(p => ({ ...p, trackerProjectId: 'id' })) }, 'the legacy file reads as the current example');
  const { trackerProjectId, ...named } = legacy.projects[0];
  const project = { ...named, kanvilId: 'app', kanvilWorkspaceId: 'other', scopes: ['app'], inbox: { kanvilId: 'inbox' } };
  const parsed = configSchema.parse({ ...current, triage: { promptFile: '/p.md' }, projects: [project] });
  assert.deepEqual([parsed.projects[0].trackerProjectId, parsed.projects[0].trackerWorkspaceId, parsed.projects[0].inbox?.trackerProjectId], ['app', 'other', 'inbox']);
});

test('the first settings save rewrites a legacy file to the tracker keys', t => {
  const f = dispatchFixture(t), path = process.env.T3_FACTORY_CONFIG!;
  const { tracker, projects, ...rest } = JSON.parse(readFileSync(path, 'utf8'));
  writeFileSync(path, JSON.stringify({ ...rest, kanvil: { url: tracker.url, workspaceId: tracker.workspaceId }, projects: projects.map(({ trackerProjectId, ...p }: { trackerProjectId: string }) => ({ ...p, kanvilId: trackerProjectId })) }, null, 2));
  const base = loadConfig(path), next = { ...base, idleMinutes: base.idleMinutes + 1 };
  saveSettings({ base, config: next }, path);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal('kanvil' in saved, false); assert.equal('kanvilId' in saved.projects[0], false);
  assert.deepEqual(saved.tracker, f.c.tracker); assert.equal(saved.projects[0].trackerProjectId, 'FIX');
  assert.deepEqual(loadConfig(path), next);
});

// The core tracker surface alone: no push feed, no claims, no Epics, and tickets without versions.
function bareTracker(full: Tracker, extra: Partial<Tracker> = {}): Tracker {
  const core = ['workspaces', 'projects', 'columns', 'labels', 'task', 'tasks', 'findTask', 'eligibleTask', 'relations', 'createTicket', 'updateTicket', 'addComment', 'addRelation'] as const;
  return { name: 'Bare', connect: async () => {}, close: async () => {}, ...Object.fromEntries(core.map(name => [name, (...args: unknown[]) => (full[name] as (...a: unknown[]) => unknown)(...args)])), ...extra } as Tracker;
}

test('a tracker without a push feed, claims or Epics runs the dispatch scenario to a started run', async t => {
  const f = dispatchFixture(t);
  const result = await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-1' }, { runtime: f.t3, tracker: bareTracker(f.kanvil) });
  assert.equal(result.reason, 'dispatched');
  assert.equal(f.launches.length, 1);
});

test('without a push feed the service opens the tracker, subscribes to nothing and still dispatches', async t => {
  let opened = 0;
  const f = serviceFixture(t, { openTracker: () => { opened++; return bareTracker(f.kanvil); } });
  const result = await f.internal.pass({ manual: true, model: 'sol', ticket: 'FIX-1' }, 'timer', 0);
  assert.equal(result.reason, 'dispatched');
  assert.equal(opened, 1); assert.equal(f.launches.length, 1);
});

test('without claims, resetting a dismissed run writes the ready status with no expected version', async t => {
  const f = dispatchFixture(t), writes: unknown[][] = [];
  // A workflow can require an owner without the tracker offering a claim to recover; the field alone is not a claim API.
  const tracker = bareTracker(f.kanvil, {
    columns: async () => [{ slug: 'todo', name: 'todo', isFinal: false, position: 0 }],
    task: async (id: string) => ({ ...f.tasks.find(task => task.id === id)!, claimRequired: true }),
    updateTicket: async (...args: unknown[]) => { writes.push(args); f.tasks[0].status = 'todo'; return {}; },
  });
  assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', ticket: 'FIX-1' }, { runtime: f.t3, tracker: bareTracker(f.kanvil) })).reason, 'dispatched');
  const job = f.store.jobs().find(j => j.taskId === 'root')!;
  f.tasks[0].status = 'in_progress';
  t.mock.method(f.t3, 'threadMissing', async () => true);
  const outcome = await dismissDeletedJob(f.c, f.store, f.t3, async () => tracker, job.id, true);
  assert.deepEqual('ticket' in outcome && outcome.ticket, { key: 'FIX-1', status: 'todo', changed: true });
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].slice(0, 4), ['FIX', 'root', undefined, { status: 'todo' }]);
});

test('without Epics, holding Epic members until their Epic starts holds nothing and an Epic start finds none', async t => {
  const f = dispatchFixture(t);
  f.c.holdEpicTicketsUntilStarted = true; writeFileSync(process.env.T3_FACTORY_CONFIG!, JSON.stringify(f.c));
  const tracker = bareTracker(f.kanvil);
  assert.equal((await cycle(f.c, f.store, { manual: true, model: 'sol', epic: 'epic' }, { runtime: f.t3, tracker })).reason, 'epic-not-found');
  const result = await cycle(f.c, f.store, {}, { runtime: f.t3, tracker });
  assert.equal(result.reason, 'dispatched');
  assert.equal(f.launches.length, 1);
});
