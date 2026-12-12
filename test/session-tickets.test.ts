import { mockTracker } from './tracker-fixture.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema } from '../src/config.ts';
import { T3 } from '../src/t3/clients.ts';
import { Kanvil } from '../src/kanvil.ts';
import { TicketNotFound } from '../src/tracker.ts';
import { FactoryService } from '../src/service.ts';
import { readStatus } from '../src/scheduler.ts';
import { Store } from '../src/store.ts';
import { v2Thread } from './v2-fixture.ts';
import { ReadContext, readPhase } from '../src/read-context.ts';

// Synthetic T3 conversation and Kanvil fixtures. No live sessions, tickets, or dispatches.
const AT = { threadStart: '2026-03-01T10:00:00.000Z', created: '2026-03-01T10:05:00.000Z', reported: '2026-03-01T10:06:00.000Z', threadEnd: '2026-03-01T10:10:00.000Z' };
const message = (id: string, type: 'assistant_message' | 'user_message', text: string, ordinal: number, startedAt = AT.reported, threadId = 'session-1') =>
  ({ id: `item-${id}`, threadId, type, messageId: `message-${id}`, text, ordinal, startedAt, updatedAt: startedAt, status: 'completed' });
const task = (id: string, number: number, projectId = 'FIX', extra: Record<string, unknown> = {}) =>
  ({ id, number, projectId, workspaceId: 'workspace', title: `Ticket ${number}`, priority: 'high', status: 'todo', createdAt: AT.created, description: 'Problem\n\nFix it.', ...extra });

function serviceFixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-session-tickets-'));
  const budget = { reservePercent: 0, minRemainingPercent: 0 };
  const c = configSchema.parse({ enabled: false, pollSeconds: 60, idleMinutes: 30, maxWaitingPRs: null,
    models: [{ id: 'sol', name: 'Sol', model: { instanceId: 'codex', model: 'fixture-sol' } }],
    quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
    runtimeMode: 'full-access', stateDir: join(dir, 'state'), t3: { url: 'http://127.0.0.1:3773', credentialFile: join(dir, 'unused') },
    tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' },
    discovery: { promptFile: join(dir, 'prompt'), emptyCooldownHours: 24 }, factorySkill: join(dir, 'skill'),
    projects: [{ name: 'Fixture', key: 'FIX', enabled: true, trackerProjectId: 'FIX', runtimeProjectId: 'FIX', repoPath: dir, githubRepo: 'fixture/FIX', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'] }],
  });
  const path = join(dir, 'config.jsonc'); writeFileSync(path, JSON.stringify(c));
  writeFileSync(c.runtime.credentialFile, JSON.stringify({ token: 'fixture-token' }));
  const thread = v2Thread({ id: 'session-1', projectId: 'FIX', title: 'Plan the uploads fix', createdAt: AT.threadStart, updatedAt: AT.threadEnd, latestUserMessageAt: AT.threadStart });
  const turnItems = [message('u1', 'user_message', 'Please file a ticket for the upload bug.', 1, AT.threadStart), message('a1', 'assistant_message', 'Created FIX-7: Fix uploads.', 2)];
  const tasks = [task('task-7', 7)];
  t.mock.method(T3.prototype, 'subscribe', async (_: unknown, signal: AbortSignal) => new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())));
  t.mock.method(T3.prototype, 'providers', async () => []);
  t.mock.method(T3.prototype, 'request', async (route: string) => {
    if (route === '/api/orchestration/shell') return { schemaVersion: 2, snapshotSequence: 1, threads: [thread], archivedThreads: [], projects: [{ id: 'FIX', title: 'Fixture', workspaceRoot: dir }] };
    if (route === `/api/orchestration/threads/${thread.id}/bounded`) return { snapshotSequence: 1, historyCursor: null, hasMoreHistory: false, projection: { thread, messages: [], runtimeRequests: [], runs: [], providerSessions: [], turnItems } };
    throw new Error(`Unexpected T3 route ${route}`);
  });
  t.mock.method(Kanvil.prototype, 'connect', async () => {}); t.mock.method(Kanvil.prototype, 'close', async () => {});
  mockTracker(t, Kanvil.prototype, async (name: string, args: Record<string, unknown>) => {
    if (name === 'labels') return tasks.map(x => ({ name: 'feat', taskId: x.id, workspaceId: 'workspace' }));
    if (name === 'relations') return [];
    if (name === 'tickets') return { data: { workspaceId: 'workspace', columns: [{ tasks: [] }] }, pagination: { total: 0, totalPages: 1 } };
    if (name === 'projects') return [{ id: 'FIX', name: 'Fixture', slug: 'FIX', workspaceId: 'workspace' }];
    if (name === 'columns') return [{ slug: 'todo', name: 'To Do', isFinal: false, position: 0 }, { slug: 'done', name: 'Done', isFinal: true, position: 1 }];
    if (name === 'ticketByKey') { const found = tasks.find(x => `${x.projectId}-${x.number}` === args.ticketId); if (!found) throw new Error('Kanvil ticketByKey failed'); return structuredClone(found); }
    if (name === 'ticket') { const found = tasks.find(x => x.id === args.taskId); if (!found) throw new Error('Kanvil ticket failed'); return structuredClone(found); }
    throw new Error(`Unexpected Kanvil tool ${name}`);
  });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The web page's view: its own Store connection beside the service's.
  let reader: Store | undefined;
  t.after(() => reader?.close());
  const status = (): any => readStatus(c, reader ??= new Store(c.stateDir));
  const until = async (ready: (s: any) => boolean, ms = 8000) => { for (let n = 0; n < ms / 25 && !ready(status()); n++) await new Promise(resolve => setTimeout(resolve, 25)); return status(); };
  return { dir, c, path, thread, tasks, turnItems, status, until };
}

test('Kanvil reconnects invalidate only recoverable session tickets in scope', async t => {
  const f = serviceFixture(t), store = new Store(f.c.stateDir), writer = new Store(f.c.stateDir);
  t.after(() => { writer.close(); store.close(); });
  const service = new FactoryService(f.path), internal = Object.assign(service as any, { store });
  const wake = t.mock.method(service, 'wake', () => {});
  let notify!: Parameters<Kanvil['subscribe']>[0];
  t.mock.method(Kanvil.prototype, 'subscribe', async (callback: typeof notify) => { notify = callback; });
  await internal.ensureTracker(f.c);
  for (let n = 0; n < 6; n++) writer.saveSessionTicket({
    taskId: String(n), projectId: n < 4 ? 'a' : 'b', key: 'FIX-' + n, number: n, title: 'Fixture', priority: 'medium',
    status: 'todo', labels: [], createdAt: AT.created, firstSeenAt: AT.reported, refreshedAt: AT.reported, sources: [],
    missing: n === 0, archived: n === 1, dismissedAt: n === 2 ? AT.reported : undefined,
    consumed: n === 3 ? { jobId: 'run', at: AT.reported } : undefined,
  });
  const due = () => writer.sessionTickets().filter(r => r.refreshAfter === new Date(0).toISOString()).map(r => r.taskId);
  const reads = t.mock.method(store, 'sessionTickets');
  const prepared = t.mock.method(store.db, 'prepare');
  const event = { id: '1', projectId: 'a', type: 'stream.connected', ticketId: null };
  notify(event);
  assert.deepEqual(due(), ['0', '1']);
  const version = writer.dataVersion();
  notify(event);
  assert.equal(writer.dataVersion(), version, 'already due rows do not write again');
  notify({ ...event, ticketId: '4', type: 'ticket.moved_away' });
  assert.deepEqual(due(), ['0', '1', '4']);
  notify();
  assert.deepEqual(due(), ['0', '1', '4', '5']);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal(wake.mock.callCount(), 4);
  const sql = prepared.mock.calls.map(c => c.arguments[0]).find(q => q.startsWith('UPDATE session_tickets'))!;
  assert.match(String(store.db.prepare('EXPLAIN QUERY PLAN ' + sql).get('due', 'due', 'a')?.detail), /SEARCH session_tickets USING INDEX session_refresh_project/);
});

test('settings reload replaces the Kanvil client when a project workspace changes', async t => {
  const f = serviceFixture(t), workspaces: string[] = [];
  t.mock.method(Kanvil.prototype, 'connect', async function(this: Kanvil) { workspaces.push(this.workspaceId('FIX')); });
  const service = new FactoryService(f.path);
  try {
    await service.start();
    await f.until(() => workspaces.includes('workspace'));
    f.c.projects[0].trackerWorkspaceId = 'other';
    writeFileSync(f.path, JSON.stringify(f.c));
    service.wake('fixture');
    await f.until(() => workspaces.includes('other'));
    assert(workspaces.includes('other'), 'the running service uses the saved project workspace on its next read');
  } finally { await service.stop(); }
});

// Regression proof for the ticket's first acceptance criterion: paused automation, no browser, no skill run.
test('the scheduler collects a session-created ticket into status on its own and keeps it across a restart', { timeout: 20000 }, async t => {
  const f = serviceFixture(t);
  let service = new FactoryService(f.path);
  try {
    await service.start();
    const published = await f.until(s => s.sessionTickets?.rows?.length > 0);
    assert.deepEqual(published.sessionTickets?.rows.map((r: any) => r.key), ['FIX-7'], 'the creation report reaches status without a skill run');
    const row = published.sessionTickets.rows[0];
    assert.equal(row.taskId, 'task-7');
    assert.deepEqual(row.sources.map((s: any) => [s.threadId, s.messageId]), [['session-1', 'message-a1']], 'the row keeps its source session and message');
    assert.deepEqual(row.labels, ['feat']);
    assert.equal(existsSync(join(f.c.stateDir, 'status.json')), false, 'a pass writes no status file');
  } finally { await service.stop(); }
  service = new FactoryService(f.path);
  try {
    await service.start();
    const restarted = await f.until(s => s.sessionTickets?.rows?.length > 0);
    assert.deepEqual(restarted.sessionTickets?.rows.map((r: any) => r.key), ['FIX-7'], 'the list survives a scheduler restart');
  } finally { await service.stop(); }
});

// Direct collector coverage: synthetic sessions, history pages and tracker answers, with every read scriptable.
const { startedTickets, collectSessionTickets, creationReports, dismissSessionTicket, sessionTicketStatus, sessionTicketsError } = await import('../src/session-tickets.ts');
// The notice's headline and each problem's affected tickets or sessions and raw causes, as one searchable text.
const errorText = (error?: { message: string; problems?: { subjects: string[]; raw: string[] }[] } | null) => [error?.message, ...(error?.problems ?? []).flatMap(p => [...p.subjects, ...p.raw])].join('\n');
const { T3: T3Client } = await import('../src/t3/clients.ts'), { Kanvil: KanvilClient } = await import('../src/kanvil.ts');
const LINK = (taskId: string, project = 'FIX', legacy = false) => legacy
  ? `https://tracker.example.test/dashboard/workspace/old-workspace/project/${project}/task/${taskId}`
  : `https://kanvil.example.test/projects/${project}/tickets/${taskId}`;
const sectionedBatch = (legacy = false) => {
  const ref = (n: number) => `[FIX-${n}](${LINK(legacy ? `source-${n}` : `task-${n}`, legacy ? 'old-project' : 'FIX', legacy)})`;
  const rows = (numbers: number[]) => '| Ticket | What it adds | Difficulty |\n|---|---|---|\n' + numbers.map(n => `| ${ref(n)} | Feature ${n}, related to FIX-99 | med |`).join('\n');
  return `I filed 9 tickets: the foundation plus 8 group tickets.\n\n**Foundation**\n- ${ref(1)} Foundation.\n\n**Blocked by FIX-1 (6 tickets)**\n\n${rows([2, 3, 4, 5, 6, 7])}\n\n**Not blocked, linked as related (2 tickets)**\n\n${rows([8, 9])}\n\n**Not filed:**\n- FIX-99 is only an idea.`;
};

test('sectioned creation batches retain heading-adjacent lists and all associated tables', () => {
  for (const legacy of [false, true]) {
    const refs = creationReports(sectionedBatch(legacy));
    assert.deepEqual(refs.filter(r => r.kind === 'key').map(r => r.value), legacy ? [] : Array.from({ length: 9 }, (_, i) => `FIX-${i + 1}`));
    if (legacy) assert.equal(refs.length, 9, 'legacy labels cannot create candidates in the current key namespace');
    assert.deepEqual(refs.filter(r => r.kind !== 'key').map(r => r.value), Array.from({ length: 9 }, (_, i) => `${legacy ? 'source' : 'task'}-${i + 1}`));
  }
  for (const heading of ['**Existing tickets**', '## Related tickets', '**Examples**', '**Not created**']) {
    assert.deepEqual(creationReports(`Filed tickets.\n\n${heading}\n- FIX-99`), [], heading);
  }
});

test('historical creation confirmation uses imported original dates instead of native import times', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  for (let n = 1; n <= 9; n++) f.tasks.push(task(`native-${n}`, n, 'FIX', {
    createdAt: '2026-03-10T00:00:00Z', status: n === 9 ? 'done' : 'todo',
    description: `Original work.\n---\nKaneo source: FIX-${n}\nSource task ID: source-${n}\nSource created: ${AT.created}\n`,
  }));
  f.bounded.set('s1', { items: [message('filed', 'assistant_message', 'Filed tickets: ' + f.tasks.map(t => `FIX-${t.number}`).join(', '), 2, AT.reported, 's1')], cursor: null, more: false });
  await f.collect({ lookups: 100 });
  assert.equal(f.store.sessionTickets().length, 9, 'all nine original creations are confirmed');
  assert.equal(f.keys().length, 8, 'only the eight To do records are actionable');
  assert.ok(f.store.sessionTickets().every(row => row.createdAt === AT.created));
});

test('version-3 histories recover all imported creations by stable legacy IDs after renumbering', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  for (let n = 1; n <= 9; n++) f.tasks.push(task(`native-${n}`, 100 + n, 'FIX', {
    createdAt: '2026-03-10T00:00:00Z', status: n === 9 ? 'done' : 'todo',
    description: `Original work.\n---\nKaneo source: FIX-${n}\nSource task ID: source-${n}\nSource created: ${AT.created}\n`,
  }));
  // A current number collision must never replace the original task's stable import identity.
  f.tasks.push(task('collision', 1, 'FIX', { createdAt: AT.created }));
  f.store.saveSessionThread({ id: 's1', title: 'Source', projectId: 'FIX', createdAt: AT.threadStart, updatedAt: AT.threadEnd, lastOrdinal: 20, reportVersion: 3, upstreamReview: false, pending: [] });
  f.bounded.set('s1', { items: [message('latest', 'assistant_message', 'Nothing new.', 20, AT.reported, 's1')], cursor: 'older', more: true });
  f.history.set('older', { items: [message('filed', 'assistant_message', sectionedBatch(true), 2, AT.reported, 's1')], cursor: null, more: false });
  assert.equal(await f.collect({ reads: 1 }), true, 'the current old parser version starts bounded recovery');
  f.store.close(); f.store = new Store(f.c.stateDir);
  f.failing.add('/api/orchestration/threads/s1/history?cursor=older&view=activity');
  await f.collect({ reads: 1 });
  const rec = f.store.sessionThread('s1')!;
  assert.equal(rec.backfill?.cursor, 'older');
  delete rec.retryAfter; f.store.saveSessionThread(rec);
  const before = f.calls.filter(c => c === 'tickets').length;
  await f.collect({ lookups: 100 });
  assert.equal(f.store.sessionTickets().length, 9);
  assert.deepEqual(f.keys(), Array.from({ length: 8 }, (_, i) => `FIX-${101 + i}`));
  assert.equal(f.store.sessionTicket('collision'), undefined);
  assert.ok(f.store.sessionTickets().every(row => row.createdAt === AT.created && row.sources.length === 1 && row.sources[0]!.messageId === 'message-filed'));
  assert.ok(f.calls.filter(c => c === 'tickets').length - before <= f.projects.length, 'references share project snapshots within the batch');
  await f.drain();
  assert.equal(f.store.sessionTickets().length, 9, 'replay remains idempotent');
});

for (const invalid of ['duplicate', 'bad-date', 'truncated', 'unavailable', 'missing-project']) test(`historical import ${invalid} keeps creation evidence pending`, async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  const description = `Original.\n---\nKaneo source: FIX-7\nSource task ID: source-7\n` + (invalid === 'truncated' ? '' : `Source created: ${invalid === 'bad-date' ? 'invalid-date' : AT.created}\n`);
  f.tasks.push(task('native', 77, 'FIX', { description, createdAt: '2026-03-10T00:00:00Z' }));
  if (invalid === 'duplicate') f.tasks.push(task('duplicate', 78, 'FIX', { description, createdAt: '2026-03-10T00:00:00Z' }));
  if (invalid === 'unavailable') f.failing.add('tickets');
  if (invalid === 'missing-project') t.mock.method(f.kanvil, 'tasks', async () => { throw new TicketNotFound('Project snapshot unavailable'); });
  f.bounded.set('s1', { items: [message('filed', 'assistant_message', `Filed [FIX-7](${LINK('source-7', 'old-project', true)}).`, 2, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  assert.equal(f.keys().length, 0);
  assert.ok(f.store.sessionThread('s1')!.pending.some(ref => ref.kind === 'legacy-task'), 'bad provenance or a failed snapshot retains the stable legacy reference');
  assert.ok(f.status().error);
});

test('historical confirmation preserves migrated dismissal and consumption tombstones', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  for (const n of [7, 8]) {
    f.tasks.push(task(`native-${n}`, 10 * n, 'FIX', { createdAt: '2026-03-10T00:00:00Z', description: `Original.\n---\nKaneo source: FIX-${n}\nSource task ID: source-${n}\nSource created: ${AT.created}\n` }));
    f.store.saveSessionTicket({ taskId: `native-${n}`, projectId: 'FIX', key: `FIX-${10 * n}`, number: 10 * n, title: 'Retained', priority: 'high', status: 'todo', labels: [], createdAt: AT.created, firstSeenAt: AT.reported, refreshedAt: AT.reported, sources: [], ...(n === 7 ? { dismissedAt: AT.reported } : { consumed: { jobId: 'launched', at: AT.reported } }) });
  }
  f.bounded.set('s1', { items: [message('filed', 'assistant_message', `Filed tickets:\n- [FIX-7](${LINK('source-7', 'old-project', true)})\n- [FIX-8](${LINK('source-8', 'old-project', true)})`, 2, AT.reported, 's1')], cursor: null, more: false });
  await f.collect({ lookups: 100 });
  assert.deepEqual(f.keys(), []);
  assert.equal(f.store.sessionTickets().length, 2);
  assert.equal(f.store.sessionTicket('native-7')!.dismissedAt, AT.reported);
  assert.equal(f.store.sessionTicket('native-8')!.consumed?.jobId, 'launched');
  assert.ok(f.store.sessionTickets().every(row => row.sources.length === 1));
});

test('tracker events invalidate historical identity snapshots before the next reference', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  for (const n of [7, 8]) f.tasks.push(task(`native-${n}`, 10 * n, 'FIX', { createdAt: '2026-03-10T00:00:00Z', description: `Original.\n---\nKaneo source: FIX-${n}\nSource task ID: source-${n}\nSource created: ${AT.created}\n` }));
  const tasks = f.kanvil.tasks.bind(f.kanvil);
  let reads = 0;
  t.mock.method(f.kanvil, 'tasks', async (...args: Parameters<Kanvil['tasks']>) => {
    const rows = await tasks(...args);
    if (args[0] === 'FIX' && ++reads === 1) { f.tasks[0]!.title = 'Updated by event'; f.kanvil.revision++; }
    return rows;
  });
  f.bounded.set('s1', { items: [message('filed', 'assistant_message', `Filed tickets:\n- [FIX-7](${LINK('source-7', 'old-project', true)})\n- [FIX-8](${LINK('source-8', 'old-project', true)})`, 2, AT.reported, 's1')], cursor: null, more: false });
  await f.collect({ lookups: 100 });
  assert.equal(f.store.sessionTicket('native-7')!.title, 'Updated by event');
  assert.equal(reads, 2, 'an event replaces the shared snapshot; aliases reuse the replacement');
});

test('historical snapshot confirmation retries after yielding to a foreground command', { timeout: 10000 }, async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  f.tasks.push(task('native-7', 77, 'FIX', { createdAt: '2026-03-10T00:00:00Z', description: `Original.\n---\nKaneo source: FIX-7\nSource task ID: source-7\nSource created: ${AT.created}\n` }));
  f.bounded.set('s1', { items: [message('filed', 'assistant_message', `Filed [FIX-7](${LINK('source-7', 'old-project', true)}).`, 2, AT.reported, 's1')], cursor: null, more: false });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), events: string[] = [];
  const tasks = f.kanvil.tasks.bind(f.kanvil);
  let reads = 0;
  t.mock.method(f.kanvil, 'tasks', async (...args: Parameters<Kanvil['tasks']>) => {
    if (args[0] === 'FIX' && ++reads === 1) { entered.resolve(); await release.promise; }
    return tasks(...args);
  });
  const context = new ReadContext();
  const work = context.run(() => f.collect({ lookups: 100 }));
  await entered.promise;
  await new ReadContext().run(async () => { events.push('foreground'); });
  release.resolve();
  await work;
  assert.deepEqual(events, ['foreground']);
  assert.deepEqual(f.keys(), ['FIX-77'], 'the shared snapshot survives unrelated foreground work without another read');
  assert.equal(reads, 1);
  assert.deepEqual(f.store.sessionThread('s1')!.pending, []);
  assert.equal(f.status().error, null, 'independent foreground work is not a tracker outage');
});

test('session sources are unique by thread and retain the latest creation report', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'), f.session('s2', { title: 'Session s1' }));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1'), message('a2', 'assistant_message', 'Created FIX-7.', 2, AT.threadEnd, 's1')], cursor: null, more: false });
  f.bounded.set('s2', { items: [message('b1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's2')], cursor: null, more: false });
  await f.drain();
  const row = f.store.sessionTicket('task-7')!;
  // Older reports may arrive through backfill after a newer report was already stored.
  f.store.saveSessionTicket({ ...row, sources: row.sources.toReversed() });
  assert.deepEqual(f.status().rows[0].sources.map(s => [s.threadId, s.messageId, s.at]).toSorted(), [
    ['s1', 'message-a2', AT.threadEnd], ['s2', 'message-b1', AT.reported],
  ], 'each creating session appears once, using its latest report even when storage order differs');
  assert.equal(f.store.sessionTicket('task-7')!.sources.length, 3, 'all message provenance remains stored');
});

test('Factory discovery threads are excluded from old rows, fresh scans, retries and refreshes', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-8', 8), task('task-9', 9));
  f.sessions.push(f.session('ordinary'), f.session('legacy'), f.session('owned'));
  f.bounded.set('ordinary', { items: [message('a1', 'assistant_message', 'Created FIX-8.', 1, AT.reported, 'ordinary')], cursor: null, more: false });
  f.bounded.set('legacy', { items: [message('b1', 'assistant_message', 'Created FIX-7 and FIX-8.', 1, AT.reported, 'legacy')], cursor: null, more: false });
  f.bounded.set('owned', { items: [message('c1', 'assistant_message', 'Created FIX-9.', 1, AT.reported, 'owned')], cursor: null, more: false });
  await f.drain();
  const rec = f.store.sessionThread('legacy')!;
  f.store.saveSessionThread({ ...rec, title: 'Factory Discovery: Fixture', pending: [{ kind: 'key', value: 'FIX-99', messageId: 'pending', at: AT.reported, attempts: 1, error: 'Old lookup error' }], error: 'Old history error' });
  for (const row of f.store.sessionTickets()) f.store.saveSessionTicket({ ...row, refreshAfter: '2000-01-01T00:00:00Z', sources: row.sources.map(s => s.threadId === 'legacy' ? { ...s, title: 'Factory Discovery: Fixture' } : s) });
  f.store.save({ id: 'discovery-job', kind: 'discovery', projectId: 'FIX', taskId: null, ticketKey: null, threadId: 'owned', messageId: 'start', createdAt: AT.threadStart, completedAt: AT.threadEnd, state: 'complete', reason: 'Done', lastPersonalActivity: null, reportPath: join(f.dir, 'report'), command: null, prUrls: [] });
  assert.deepEqual(f.keys(), ['FIX-8'], 'legacy discovery titles and retained job ownership exclude discovery-only tickets');
  assert.deepEqual(f.status().rows[0].sources.map(s => s.threadId), ['ordinary'], 'mixed tickets keep their ordinary source');
  assert.equal(f.store.sessionTicket('task-8')!.sources.length, 2, 'exclusion preserves stored provenance');
  f.sessions.push(f.session('fresh', { title: 'factory discovery: New project' }), f.session('discussion', { title: 'Discuss Factory Discovery: settings' }));
  f.calls.length = 0;
  await f.drain();
  assert.equal(f.calls.some(c => /\/threads\/(legacy|owned|fresh)\//.test(c)), false, 'discovery history is not scanned');
  assert.equal(f.calls.filter(c => c === 'ticketByKey').length, 0, 'discovery references are not confirmed');
  assert.equal(f.calls.filter(c => c === 'ticket').length, 1, 'only the mixed ticket with an ordinary source is refreshed');
  assert.equal(f.calls.some(c => c.includes('/threads/discussion/')), true, 'only the requested title prefix matches');
  assert.equal(f.status().error, null, 'old discovery failures do not keep the collection error alive');
});

test('upstream release-review sources are excluded from collection and existing projections', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-8', 8), task('task-9', 9));
  f.labels.set('task-9', ['upstream', 'feat']);
  f.sessions.push(f.session('ordinary'), f.session('review'));
  f.bounded.set('ordinary', { items: [message('a1', 'assistant_message', 'Created FIX-8 and FIX-9.', 1, AT.reported, 'ordinary')], cursor: null, more: false });
  f.bounded.set('review', { items: [message('b1', 'assistant_message', 'Created FIX-7 and FIX-8.', 1, AT.reported, 'review')], cursor: null, more: false });
  await f.drain();
  f.store.save({ id: 'review-job', kind: 'upstream', projectId: 'FIX', taskId: null, ticketKey: null, threadId: 'review', messageId: 'start', createdAt: AT.threadStart, completedAt: AT.threadEnd, state: 'complete', reason: 'Done', lastPersonalActivity: null, reportPath: join(f.dir, 'report'), command: null, prUrls: [] });
  assert.deepEqual(f.keys(), ['FIX-8', 'FIX-9'], 'upstream-only tickets leave the existing list');
  assert.deepEqual(f.status().rows[0].sources.map(s => s.threadId), ['ordinary'], 'mixed tickets retain only ordinary source sessions');
  assert.equal(f.store.sessionTicket('task-8')!.sources.length, 2, 'stored provenance is preserved');
  assert.ok(f.status().rows.find(r => r.key === 'FIX-9')!.labels.includes('upstream'), 'labels do not classify the source session');
  f.sessions[1] = f.session('review', { updatedAt: '2026-03-01T11:00:00Z' });
  const rec = f.store.sessionThread('review')!;
  rec.pending.push({ kind: 'key', value: 'FIX-404', messageId: 'missing', at: AT.reported, attempts: 1, error: 'Old upstream lookup failure' });
  rec.error = 'Old upstream read failure'; f.store.saveSessionThread(rec);
  f.sessions.push(f.session('fresh-review'));
  f.bounded.set('fresh-review', { items: [message('c1', 'assistant_message', 'Created FIX-10.', 1, AT.reported, 'fresh-review')], cursor: null, more: false });
  f.store.save({ ...f.store.job('review-job')!, id: 'fresh-review-job', threadId: 'fresh-review' });
  f.store.saveSessionTicket({ ...f.store.sessionTicket('task-7')!, refreshAfter: '2000-01-01T00:00:00Z' });
  f.calls.length = 0;
  assert.equal(await f.collect(), false, 'excluded upstream work cannot keep background collection queued');
  assert.equal(f.calls.some(c => /\/threads\/(review|fresh-review)\//.test(c)), false, 'new and previously collected upstream review history is not read');
  assert.equal(f.store.sessionThread('fresh-review'), undefined, 'an excluded review is never added to the scan ledger');
  assert.equal(f.calls.includes('ticketByKey'), false, 'upstream pending references are not confirmed');
  assert.equal(f.calls.includes('ticket'), false, 'upstream-only rows are not refreshed');
  assert.equal(f.status().error, null, 'excluded source failures do not keep the collection notice alive');
});

const reviewKickoff = "Review Example (`example/project`) from `v1.0` to `v2.0` with Example's `upstream-release-review` skill.";
test('legacy review kickoff requests classify upstream sources without job records', async t => {
  for (const kickoff of [reviewKickoff, '$upstream-release-review example/project v1.0..v2.0']) await t.test(kickoff, async t => {
    const f = collectorFixture(t);
    f.tasks.push(task('task-7', 7), task('task-8', 8));
    f.labels.set('task-8', ['upstream']);
    f.sessions.push(f.session('review', { title: 'Ordinary title' }), f.session('ordinary', { title: 'Upstream release: Example' }));
    f.bounded.set('review', { items: [message('u1', 'user_message', kickoff, 1, AT.threadStart, 'review'), message('a1', 'assistant_message', 'Created FIX-7.', 2, AT.reported, 'review')], cursor: null, more: false });
    f.bounded.set('ordinary', { items: [message('u2', 'user_message', `Review docs from start to finish with upstream-release-review skill examples.\n\n> ${reviewKickoff}`, 1, AT.threadStart, 'ordinary'), message('a2', 'assistant_message', 'Created FIX-8.', 2, AT.reported, 'ordinary')], cursor: null, more: false });
    await f.drain();
    assert.deepEqual(f.keys(), ['FIX-8'], 'explicit review kickoff sources are excluded without relying on titles or labels');
    assert.equal(f.store.sessionThread('review')!.upstreamReview, true);
    assert.equal(f.store.sessionThread('ordinary')!.upstreamReview, false);
    assert.equal(f.calls.filter(c => c === 'ticketByKey').length, 1, 'excluded review candidates are not confirmed');
  });
});

test('cached legacy origins backfill past known history and retain rows across read failures', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('legacy'));
  f.bounded.set('legacy', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 50, AT.reported, 'legacy')], cursor: null, more: false });
  await f.collect();
  const rec = f.store.sessionThread('legacy')!;
  delete rec.upstreamReview; f.store.saveSessionThread(rec); // old persisted scan without origin classification
  f.bounded.set('legacy', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 50, AT.reported, 'legacy')], cursor: null, more: true });
  await f.collect();
  assert.match(errorText(f.status().error), /no cursor for origin classification/);
  assert.equal(f.store.sessionThread('legacy')!.upstreamReview, undefined, 'incomplete history is not an ordinary-origin verdict');
  f.store.saveSessionThread({ ...f.store.sessionThread('legacy')!, retryAfter: undefined });
  f.bounded.set('legacy', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 50, AT.reported, 'legacy')], cursor: 'origin', more: true });
  f.history.set('origin', { items: [message('u1', 'user_message', reviewKickoff, 1, AT.threadStart, 'legacy')], cursor: null, more: false });
  assert.equal(await f.collect({ reads: 1 }), true, 'an unchanged legacy scan still classifies its older origin');
  assert.deepEqual(f.keys(), ['FIX-7'], 'unknown origin preserves the last known list');
  f.failing.add('/api/orchestration/threads/legacy/history?cursor=origin&view=activity');
  f.longOutage();
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7'], 'a failed origin read does not erase the last known row');
  assert.match(errorText(f.status().error), /Couldn't read 1 T3 session/);
  const { retryAfter, ...ready } = f.store.sessionThread('legacy')!;
  assert.ok(retryAfter); f.store.saveSessionThread(ready);
  await f.drain();
  assert.deepEqual(f.keys(), [], 'the completed origin backfill removes the legacy review source');
  assert.equal(f.store.sessionThread('legacy')!.upstreamReview, true);
  assert.equal(f.store.sessionTicket('task-7')!.sources.length, 1, 'stored provenance is preserved');
  assert.equal(f.status().error, null);
});

test('new ticket confirmations wait until an older origin is classified', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('review'));
  f.bounded.set('review', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 50, AT.reported, 'review')], cursor: 'origin', more: true });
  f.history.set('origin', { items: [message('u1', 'user_message', reviewKickoff, 1, AT.threadStart, 'review')], cursor: null, more: false });
  assert.equal(await f.collect({ reads: 1 }), true);
  assert.deepEqual(f.keys(), [], 'an unclassified review cannot briefly publish new tickets');
  assert.equal(f.calls.includes('ticketByKey'), false);
  await f.drain();
  assert.deepEqual(f.keys(), []);
  assert.equal(f.status().error, null);
});

test('creation reports name keys and task links, not mentions, prompts, examples, quotes, illustrative tables, code or negations', () => {
  const refs = (text: string) => creationReports(text).map(r => `${r.kind}:${r.value}`);
  assert.deepEqual(refs('Created FIX-7: Fix uploads.'), ['key:FIX-7']);
  assert.deepEqual(refs(`Filed two tickets:\n- [FIX-8](${LINK('task-8')}) uploads\n- FIX-9 downloads`), ['task:task-8', 'key:FIX-8', 'key:FIX-9']);
  assert.deepEqual(refs('Opened OTH-3 in the other project.'), ['key:OTH-3']);
  assert.deepEqual(refs('FIX-3 is related; see also FIX-4 and the SHA-256 digest.'), [], 'a mention is not a report');
  assert.deepEqual(refs('Example tickets:\n| Ticket | Scope |\n|---|---|\n| FIX-5 | web |'), [], 'an illustrative table is not a creation report');
  assert.deepEqual(refs('> Created FIX-6 earlier\n\nNothing else.'), [], 'quoted text is not this session\'s report');
  assert.deepEqual(refs('```\nCreated FIX-6\n```\n\nUse a key such as `FIX-6` when creating one.'), [], 'code and inline examples are not reports');
  assert.deepEqual(refs('No ticket was created for FIX-2; it already exists.'), [], 'a negated sentence is not a report');
  assert.deepEqual(refs("I couldn't create FIX-1 because it exists. I opened FIX-2 instead."), ['key:FIX-2'], 'negation covers only its own sentence');
  assert.deepEqual(refs('I did not find an existing ticket, so I created FIX-2.'), ['key:FIX-2'], 'negation binds to the creation clause, not an earlier phrase');
  assert.deepEqual(refs('Created FIX-5 without a difficulty label.'), ['key:FIX-5'], 'a negator after the verb does not negate it');
  assert.deepEqual(refs("I didn't create FIX-1 and FIX-3 after all."), [], 'a negated creation drops every key it names');
  assert.deepEqual(refs("I couldn't create FIX-1, but I opened FIX-2 instead."), ['key:FIX-2'], 'only the affirmative clause of a mixed sentence reports');
  assert.deepEqual(refs('FIX-3 was already there. Created FIX-7.'), ['key:FIX-7'], 'a key before any creation clause is a mention');
  assert.deepEqual(refs('Created FIX-1. FIX-2 is related.'), ['key:FIX-1'], 'a new sentence starts neutral');
  assert.deepEqual(refs('Created these:\n1. FIX-1\n2. FIX-2\n\nFIX-3 is related.'), ['key:FIX-1', 'key:FIX-2'], 'a numbered list continues its header');
  assert.deepEqual(refs(`Created [FIX-8](${LINK('task-8', 'elsewhere')}).`), ['task:task-8', 'key:FIX-8'], 'links are confirmed against the workspace-scoped project catalog before collection');
  assert.deepEqual(refs('Created FIX-7.\n\nCreated FIX-7 again.'), ['key:FIX-7'], 'one reference per message');
});

test('sectioned creation reports retain their ticket lists, bounded ranges and numeric shorthand', () => {
  const refs = (text: string) => creationReports(text).filter(r => r.kind === 'key').map(r => r.value);
  assert.deepEqual(refs('Ten tickets filed.\n\n**Do now**\n\n1. FIX-7 Handle reuse. Today every reader opens the DB.\n2. FIX-8 One pass.\n\n**Later**\n\n- FIX-9 Cache reads.\n\nExisting FIX-1 was linked instead.'), ['FIX-7', 'FIX-8', 'FIX-9']);
  assert.deepEqual(refs('All five tickets are filed and verified. Numbers run FIX-10 through FIX-14.\n\n**By component**\n\n- Web: FIX-10, 11, 12.\n- App: FIX-13, 14.'), ['FIX-10', 'FIX-11', 'FIX-12', 'FIX-13', 'FIX-14']);
  assert.deepEqual(refs('Three tickets filed.\n\n**By component**\n\n- Web: FIX-10, 11, 12.\n- Existing FIX-13 is related.'), ['FIX-10', 'FIX-11', 'FIX-12']);
  assert.deepEqual(refs('I will be filing tickets:\n- FIX-7'), [], 'future intent is not a creation report');
  for (const text of ['I will create tickets.\n\n- FIX-7', 'No tickets were created.\n\n**Later**\n\n- FIX-7', 'Tickets filed.\n\nExisting tickets:\n\n- FIX-7', 'Tickets filed.\n\nUnrelated discussion of FIX-7.\n\n- FIX-8']) assert.deepEqual(refs(text), [], text);
  assert.deepEqual(refs('Created FIX-1 through FIX-1000000.'), [], 'range expansion is bounded and fails closed');
});

test('creation tables collect only ticket cells under an affirmative creation report', () => {
  const table = `| Ticket | What | Priority |\n|---|---|---|\n| [FIX-7](${LINK('task-7')}) | Related to FIX-99 | high |\n| [FIX-8](${LINK('task-8')}) | Uploads | medium |\n| FIX-9 | Downloads | high |\n| FIX-10 | Search | medium |`;
  const keys = (text: string) => creationReports(text).filter(r => r.kind === 'key').map(r => r.value);
  for (const report of [`I filed 4 tickets for these, each marked factory-ready:\n\n${table}`, `Created tickets:\n${table}`, `Tickets filed.\n\n**Completed**\n\n${table}`, `Created issues:\n\n${table.replace('Ticket', 'Issue')}`, `Opened four issues:\n\n${table.replace('Ticket', 'Issue')}`]) {
    assert.deepEqual(keys(report), ['FIX-7', 'FIX-8', 'FIX-9', 'FIX-10']);
    assert.deepEqual(creationReports(report).filter(r => r.kind === 'task').map(r => r.value), ['task-7', 'task-8']);
  }
  for (const report of [table, `I will create tickets:\n\n${table}`, `No tickets were created.\n\n${table}`, `Created tickets.\n\nExisting tickets:\n\n${table}`, `Created tickets.\n\nExample:\n\n${table}`, `Created tickets.\n\nUnrelated discussion.\n\n${table}`, `Created tickets.\n\n${table.split('\n').map(line => '> ' + line).join('\n')}`, `Created tickets.\n\n\x60\x60\x60\n${table}\n\x60\x60\x60`]) assert.deepEqual(keys(report), [], report);
  assert.deepEqual(keys(`Created tickets:\n\n${table}\n\nRelated tickets:\n\n${table.replaceAll('FIX-', 'OTH-')}`), ['FIX-7', 'FIX-8', 'FIX-9', 'FIX-10']);
  assert.deepEqual(keys(`Created and verified four tickets:\n\n${table}`), ['FIX-7', 'FIX-8', 'FIX-9', 'FIX-10'], 'a compound verb still introduces the table');
  assert.deepEqual(keys('Filed, labeled, and verified two tickets:\n\n- FIX-7 Uploads\n- FIX-8 Downloads'), ['FIX-7', 'FIX-8'], 'a compound verb still introduces the list');
  assert.deepEqual(keys(`Did not create or file any tickets.\n\n${table}`), [], 'a negated compound summary does not');
  assert.deepEqual(keys('Created tickets:\n\n| Scope | Ticket |\n|---|---|\n| FIX-99 | FIX-7 |'), ['FIX-7'], 'the ticket column owns references');
  assert.deepEqual(keys('Created tickets:\n\n| Ticket | Scope |\n| FIX-7 | web |'), [], 'a Markdown table needs its header separator');
});

for (const reportVersion of [undefined, 2]) test(`legacy scan version ${reportVersion ?? 1} replays creation reports through bounded history and preserves tombstones`, async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  f.tasks.push(task('task-7', 7), task('task-8', 8), task('task-9', 9));
  const retry = { kind: 'key' as const, value: 'FIX-99', messageId: 'unconfirmed', at: AT.reported, attempts: 3, error: 'Previous failure', retryAfter: '2099-01-01T00:00:00Z' };
  f.store.saveSessionThread({ id: 's1', projectId: 'FIX', title: 'Session s1', createdAt: AT.threadStart, updatedAt: AT.threadEnd, lastOrdinal: 20, pending: [retry], upstreamReview: false, reportVersion });
  f.bounded.set('s1', { items: [message('latest', 'assistant_message', 'Nothing new.', 20, AT.reported, 's1')], cursor: 'older', more: true });
  const report = reportVersion === 2 ? 'Three tickets filed.\n\n| Ticket | Scope |\n|---|---|\n| FIX-7 | web |\n| FIX-8 | app |\n| FIX-9 | web |' : 'Three tickets filed.\n\n**Do now**\n\n- FIX-7\n- FIX-8\n- FIX-9';
  f.history.set('older', { items: [message('filed', 'assistant_message', report, 2, AT.reported, 's1')], cursor: null, more: false });
  for (const [id, number] of [['task-8', 8], ['task-9', 9]] as const) f.store.saveSessionTicket({ taskId: id, projectId: 'FIX', key: `FIX-${number}`, number, title: 'Existing marker', priority: 'high', status: 'todo', labels: [], createdAt: AT.created, firstSeenAt: AT.reported, refreshedAt: AT.reported, sources: [], ...(number === 8 ? { dismissedAt: AT.reported } : { consumed: { jobId: 'launched', at: AT.reported } }) });
  assert.equal(await f.collect({ reads: 1 }), true, 'legacy progress starts a bounded rescan');
  f.store.close(); f.store = new Store(f.c.stateDir);
  f.failing.add('/api/orchestration/threads/s1/history?cursor=older&view=activity');
  await f.collect({ reads: 1 });
  const pending = f.store.sessionThread('s1')!;
  assert.equal(pending.backfill?.cursor, 'older', 'a failed page retains its durable cursor');
  delete pending.retryAfter; f.store.saveSessionThread(pending);
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7']);
  assert.equal(f.store.sessionTicket('task-8')!.dismissedAt, AT.reported);
  assert.equal(f.store.sessionTicket('task-9')!.consumed?.jobId, 'launched');
  assert.deepEqual(f.store.sessionThread('s1')!.pending, [retry], 'existing lookup retries are retained');
  const reads = f.calls.filter(c => c.includes('/history?')).length;
  await f.drain();
  assert.equal(f.calls.filter(c => c.includes('/history?')).length, reads, 'the new parser does not rescan again');
  assert.equal(f.store.sessionTicket('task-7')!.sources.length, 1, 'replay is idempotent');
});

for (const reportVersion of [undefined, 2]) test(`paused service recovers creation reports from a version ${reportVersion ?? 1} up-to-date cursor`, { timeout: 20000 }, async t => {
  const f = serviceFixture(t), store = new Store(f.c.stateDir);
  store.saveSessionThread({ id: f.thread.id, projectId: 'FIX', title: f.thread.title, createdAt: AT.threadStart, updatedAt: AT.threadEnd, lastOrdinal: 2, pending: [], upstreamReview: false, reportVersion });
  store.close();
  f.turnItems[1]!.text = reportVersion === 2 ? 'Ticket filed.\n\n| Ticket | Scope |\n|---|---|\n| FIX-7 | Uploads |' : 'Ticket filed.\n\n**Completed**\n\n- FIX-7 Uploads.';
  const service = new FactoryService(f.path);
  try {
    await service.start();
    const s = await f.until(s => s.sessionTickets?.rows?.length > 0);
    assert.deepEqual(s.sessionTickets?.rows.map((r: any) => r.key), ['FIX-7'], 'recovered report reaches status without a browser or dispatch');
  } finally { await service.stop(); }
});

test('recent creation reports are collected before the historical replay backlog', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('old'), f.session('recent', { updatedAt: '2026-03-01T10:11:00.000Z' }));
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  f.bounded.set('old', { items: [message('old', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 'old')], cursor: null, more: false });
  f.bounded.set('recent', { items: [message('recent', 'assistant_message', 'Created FIX-8.', 1, AT.reported, 'recent')], cursor: null, more: false });
  await f.collect({ reads: 1 });
  assert.deepEqual(f.keys(), ['FIX-8'], 'the first bounded read reaches the recently updated session');
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'historical replay continues after recent sessions are current');
});

test('recent pending confirmations are collected before old replay candidates', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('old'));
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  f.bounded.set('old', { items: [message('old', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 'old')], cursor: null, more: false });
  await f.collect({ lookups: 0 });
  f.sessions.push(f.session('recent', { updatedAt: '2026-03-01T10:11:00.000Z' }));
  f.bounded.set('recent', { items: [message('recent', 'assistant_message', 'Created FIX-8.', 1, AT.reported, 'recent')], cursor: null, more: false });
  await f.collect({ reads: 1, lookups: 1 });
  assert.deepEqual(f.keys(), ['FIX-8'], 'the first confirmation reaches the recently updated session');
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8']);
});

// A Kanvil MCP call as T3 records it: the snapshot omits output; `output` is what getTurnItem returns.
const toolCall = (id: string, toolName: string, ordinal: number, output: unknown, extra: Record<string, unknown> = {}) => {
  const item = { id: `item-${id}`, threadId: 's1', type: 'dynamic_tool', toolSource: { key: 'mcp:kanvil', name: 'kanvil', kind: 'integration' }, toolName, input: { projectId: 'FIX' }, status: 'completed', ordinal, startedAt: AT.created, updatedAt: AT.created, ...extra };
  return { item: { ...item, outputOmitted: true }, detail: { ...item, output } };
};
const codexOutput = (taskId: string) => ({ result: { id: taskId, key: 'FIX-0' } });
const claudeOutput = (taskId: string) => ({ content: JSON.stringify({ result: { id: taskId, key: 'FIX-0' } }) });

test('tickets created through Kanvil tool calls are collected whatever the report says', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  f.tasks.push(task('task-7', 7), task('task-8', 8), task('task-9', 9), task('task-10', 10), task('task-11', 11), task('task-12', 12, 'FIX', { createdAt: '2026-02-01T00:00:00Z' }));
  const calls = [
    toolCall('codex', 'kanvil.create_ticket', 2, codexOutput('task-7')),
    toolCall('claude', 'mcp__kanvil__create_ticket', 3, claudeOutput('task-8')),
    toolCall('failed', 'kanvil.create_ticket', 4, codexOutput('task-9'), { status: 'failed' }),
    toolCall('read', 'kanvil.get_ticket', 5, codexOutput('task-10')),
    toolCall('other', 'other.create_ticket', 6, codexOutput('task-11'), { toolSource: { key: 'mcp:other', name: 'other', kind: 'integration' } }),
    toolCall('existing', 'kanvil.create_ticket', 7, codexOutput('task-12')),
    toolCall('garbled', 'kanvil.create_ticket', 8, { content: 'not json' }),
  ];
  for (const call of calls) f.details.set(call.item.id, call.detail);
  f.bounded.set('s1', { items: [...calls.map(call => call.item), message('done', 'assistant_message', 'Done. The audit is complete.', 9, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'only completed Kanvil creations inside the session window');
  assert.deepEqual(f.store.sessionThread('s1')!.pending, [], 'an unparsable output is dropped, not retried');
  assert.deepEqual(f.store.sessionTicket('task-7')!.sources.map(s => s.messageId), ['item-codex']);
});

test('a Kanvil creation still running at scan time is confirmed once it completes', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  const running = toolCall('running', 'kanvil.create_ticket', 2, undefined, { status: 'running' });
  const cancelled = toolCall('cancelled', 'kanvil.create_ticket', 3, codexOutput('task-8'), { status: 'cancelled' });
  f.details.set(running.item.id, running.detail);
  f.details.set(cancelled.item.id, cancelled.detail);
  f.bounded.set('s1', { items: [running.item, cancelled.item], cursor: null, more: false });
  await f.drain();
  const ref = f.store.sessionThread('s1')!.pending[0]!;
  assert.deepEqual([ref.value, ref.attempts, ref.error], ['item-running', 0, undefined], 'waiting is not a failure');
  assert.equal(f.status().error, null);
  f.details.set(running.item.id, { ...running.detail, status: 'completed', output: codexOutput('task-7') });
  const rec = f.store.sessionThread('s1')!; delete rec.pending[0]!.retryAfter; f.store.saveSessionThread(rec);
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7'], 'the finished call is confirmed; a cancelled one never is');
  assert.deepEqual(f.store.sessionThread('s1')!.pending, []);
});

test('tool-call references retry a failed T3 read and are found on older activity pages', async t => {
  const f = collectorFixture(t);
  f.sessions.push(f.session('s1'));
  f.tasks.push(task('task-7', 7));
  const call = toolCall('codex', 'kanvil.create_ticket', 2, codexOutput('task-7'));
  const inherited = toolCall('fork', 'kanvil.create_ticket', 1, codexOutput('task-7'), { threadId: 'parent' });
  f.details.set(call.item.id, call.detail);
  f.bounded.set('s1', { items: [message('latest', 'assistant_message', 'Nothing new.', 20, AT.reported, 's1')], cursor: 'older', more: true });
  f.history.set('older', { items: [{ ...inherited.item, sourceThreadId: 'parent' }, call.item], cursor: null, more: false });
  f.failing.add('turnItem:s1:item-codex');
  await f.drain();
  assert.deepEqual(f.keys(), [], 'a failed read leaves the reference pending');
  const ref = f.store.sessionThread('s1')!.pending[0]!;
  assert.equal(ref.attempts, 1);
  assert.match(f.status().error?.message ?? '', /getTurnItem failed/);
  const rec = f.store.sessionThread('s1')!; rec.pending[0]!.retryAfter = undefined; f.store.saveSessionThread(rec);
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7']);
  assert.equal(f.calls.filter(c => c.startsWith('turnItem:') && !c.includes(':item-codex')).length, 0, 'inherited items are not read');
});

function collectorFixture(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-collector-'));
  const budget = { reservePercent: 0, minRemainingPercent: 0 };
  const c = configSchema.parse({ enabled: false, pollSeconds: 60, idleMinutes: 30, maxWaitingPRs: null,
    models: [{ id: 'sol', name: 'Sol', model: { instanceId: 'codex', model: 'fixture-sol' } }],
    quota: { maxAgeSeconds: 300, claude: { fiveHour: budget, weekly: budget, fable: budget }, codex: { weekly: budget } },
    runtimeMode: 'full-access', stateDir: join(dir, 'state'), t3: { url: 'http://127.0.0.1:3773', credentialFile: join(dir, 'unused') },
    tracker: { kind: 'kanvil', url: 'https://kanvil.example.test', workspaceId: 'workspace' },
    discovery: { promptFile: join(dir, 'prompt'), emptyCooldownHours: 24 }, factorySkill: join(dir, 'skill'),
    projects: [{ name: 'Fixture', key: 'FIX', enabled: true, trackerProjectId: 'FIX', runtimeProjectId: 'FIX', repoPath: dir, githubRepo: 'fixture/FIX', baseBranch: 'main', readyStatuses: ['todo'], doneStatuses: ['done'] }],
  });
  const session = (id: string, extra: Record<string, unknown> = {}) => ({ id, projectId: 'FIX', title: `Session ${id}`, createdAt: AT.threadStart, updatedAt: AT.threadEnd, lineage: { parentThreadId: null, relationshipToParent: null }, ...extra });
  type Page = { items: unknown[]; cursor: string | null; more: boolean };
  const f = {
    dir, c, store: new Store(c.stateDir), t3: new T3Client(c.runtime), kanvil: new KanvilClient(c.tracker),
    sessions: [] as Record<string, unknown>[], bounded: new Map<string, Page>(), history: new Map<string, Page>(),
    details: new Map<string, unknown>(), tasks: [] as Record<string, unknown>[], labels: new Map<string, string[]>(), failing: new Set<string>(), down: new Set<string>(), calls: [] as string[],
    projects: [{ id: 'FIX', name: 'Fixture', slug: 'FIX' }, { id: 'OTH', name: 'Other', slug: 'OTH' }] as Record<string, unknown>[],
    session, task, message, LINK,
    collect: (budget?: { reads?: number; lookups?: number; refreshes?: number }) => collectSessionTickets(c, f.store, f.t3, f.kanvil, budget),
    status: () => sessionTicketStatus(c, f.store),
    keys: () => sessionTicketStatus(c, f.store).rows.map(r => r.key),
    // An outage that began long ago has outlasted the notice's grace period.
    longOutage: () => f.store.set('sessionTickets:outageSince', '1'),
    // Collect until no work remains, as the service does batch after batch.
    drain: async () => { for (let n = 0; n < 50; n++) if (!await f.collect()) return; throw new Error('collection did not settle'); },
  };
  t.mock.method(f.t3, 'request', async (route: string) => {
    f.calls.push(route);
    if (f.failing.has(route) || f.down.has(route)) { f.failing.delete(route); throw new Error(`T3 ${route} returned HTTP 503`); }
    if (route === '/api/orchestration/shell') return { threads: f.sessions, archivedThreads: [], projects: [] };
    const bounded = route.match(/^\/api\/orchestration\/threads\/([^/]+)\/bounded$/);
    if (bounded) { const page = f.bounded.get(bounded[1]) ?? { items: [], cursor: null, more: false }; return { historyCursor: page.cursor, hasMoreHistory: page.more, projection: { turnItems: page.items } }; }
    const history = route.match(/^\/api\/orchestration\/threads\/([^/]+)\/history\?cursor=([^&]+)&view=activity$/);
    if (history) { const page = f.history.get(decodeURIComponent(history[2])); if (!page) throw new Error('T3 history page returned HTTP 404'); return { items: page.items.map((item: any) => ({ sourceThreadId: item.sourceThreadId ?? history[1], item })), nextCursor: page.cursor, hasMoreHistory: page.more }; }
    throw new Error(`Unexpected T3 route ${route}`);
  });
  // The bounded snapshot omits tool output; the full item comes from T3's getTurnItem RPC.
  (f.t3 as any).turnItem = async (threadId: string, itemId: string) => {
    const route = `turnItem:${threadId}:${itemId}`;
    f.calls.push(route);
    if (f.failing.has(route)) { f.failing.delete(route); throw new Error('T3 getTurnItem failed'); }
    return f.details.get(itemId) ?? null;
  };
  mockTracker(t, f.kanvil, async (name: string, args: Record<string, unknown>) => {
    f.calls.push(name);
    if (f.failing.has(name)) { f.failing.delete(name); throw new Error(`Kanvil ${name} failed; check its authenticated connection`); }
    if (name === 'labels') return [...f.labels].flatMap(([taskId, names]) => names.map(n => ({ name: n, taskId, workspaceId: 'workspace' })));
    if (name === 'projects') return structuredClone(f.projects);
    if (name === 'columns') return [{ slug: 'backlog', name: 'Backlog', isFinal: false, position: 0 }, { slug: 'todo', name: 'To do', isFinal: false, position: 0 }, { slug: 'done', name: 'Done', isFinal: true, position: 1 }];
    if (name === 'tickets') return { data: { columns: [{ tasks: f.tasks.filter(row => row.projectId === args.projectId) }] }, pagination: { totalPages: 1 } };
    if (name === 'ticketByKey') { const found = f.tasks.find(x => `${x.projectId}-${x.number}` === args.ticketId && x.projectId === args.projectId); if (!found) throw new TicketNotFound('Kanvil ticket not found or inaccessible'); return structuredClone(found); }
    if (name === 'ticket') { const found = f.tasks.find(x => x.id === args.taskId); if (!found) throw new TicketNotFound('Kanvil ticket not found or inaccessible'); return structuredClone(found); }
    throw new Error(`Unexpected Kanvil tool ${name}`);
  });
  t.after(() => { f.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

async function httpTracker(t: test.TestContext, f: ReturnType<typeof collectorFixture>, readTask: (url: URL) => unknown) {
  t.mock.method(f.kanvil, 'task', async (id: string, projectId?: string) => {
    const url = new URL(`/api/v1/projects/${projectId ?? 'FIX'}/tickets/${id}`, 'https://tracker.example');
    const row = await readTask(url);
    return row as any;
  });
}

test('session ticket keys resolve with their native project context', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  const paths: string[] = [];
  await httpTracker(t, f, url => {
    paths.push(url.pathname);
    if (url.pathname === '/api/v1/projects/FIX/tickets/FIX-7') {
      return f.tasks[0];
    }
    throw new Error(`Unexpected tracker path ${url.pathname}`);
  });
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7'], 'reported ticket is confirmed with the native project and key');
  assert.equal(f.status().error, null);
  assert.ok(paths.includes('/api/v1/projects/FIX/tickets/FIX-7'), 'key lookup uses the tracker endpoint directly');
});

test('missing session ticket references retire and missing saved tickets leave the actionable list', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  const rec = f.store.sessionThread('s1')!;
  // Persisted failures from before the client could distinguish absence from an outage.
  rec.pending = [{ kind: 'key', value: 'FIX-404' }, { kind: 'task', value: 'missing-task' }].map(ref => ({ ...ref, kind: ref.kind as 'key' | 'task', messageId: 'missing', at: AT.reported, attempts: 4, error: 'Old generic connection error', retryAfter: '2000-01-01T00:00:00Z' }));
  f.store.saveSessionThread(rec);
  await httpTracker(t, f, url => { throw new TicketNotFound('Kanvil ticket not found or inaccessible'); });
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7'], 'existing rows survive absent creation references');
  assert.equal(f.store.sessionThread('s1')!.pending.length, 0, 'explicitly missing task and key references are retired');
  assert.equal(f.status().error, null, 'definitive absence is not a collection failure');
  const row = f.store.sessionTicket('task-7')!;
  f.store.saveSessionTicket({ ...row, refreshAfter: '2000-01-01T00:00:00Z' });
  await f.collect();
  assert.deepEqual(f.keys(), [], 'absence on refresh removes a missing ticket from the actionable list');
  assert.equal(f.store.sessionTicket('task-7')!.missing, true, 'the stored row and its provenance remain recoverable');
  assert.equal(f.store.sessionTicket('task-7')!.refreshedAt, row.refreshedAt);
  assert.equal(f.status().error, null, 'missing tickets do not make collection fail');
});

test('session collection and refresh use the project catalog workspace rather than the default workspace', async t => {
  const f = collectorFixture(t);
  f.c.projects[0].trackerWorkspaceId = 'other';
  f.projects[0].workspaceId = 'other';
  f.tasks.push(task('task-7', 7, 'FIX', { workspaceId: 'other' }));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7'], 'a reported ticket in another configured workspace is collected');
  const saved = f.store.sessionTicket('task-7')!;
  f.tasks[0].title = 'Updated title';
  f.store.saveSessionTicket({ ...saved, refreshAfter: new Date(0).toISOString() });
  await f.collect();
  assert.equal(f.store.sessionTicket('task-7')!.title, 'Updated title', 'refresh retains tickets in the mapped workspace');
  f.tasks[0].workspaceId = 'unexpected';
  f.projects[0].workspaceId = 'unexpected';
  f.store.set('sessionCatalog', 'null');
  f.store.saveSessionTicket({ ...f.store.sessionTicket('task-7')!, refreshAfter: new Date(0).toISOString() });
  await f.collect();
  assert.deepEqual(f.keys(), [], 'refresh still excludes a ticket that disagrees with its catalog workspace');
});

test('tickets in an archived or removed project leave the list without a workspace-move error and recover on restore', async t => {
  for (const realtime of [false, true]) await t.test(`realtime=${realtime}`, async t => {
    const f = collectorFixture(t);
    f.tasks.push(task('task-7', 7));
    f.sessions.push(f.session('s1'));
    f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
    await f.collect();
    const saved = f.store.sessionTicket('task-7')!;
    Object.defineProperty(f.kanvil, 'realtime', { value: realtime });
    // Archiving removes the project from Kanvil.projects(), but its tickets remain readable.
    f.projects.shift();
    f.store.set('sessionCatalog', 'null');
    f.store.saveSessionTicket({ ...saved, refreshAfter: new Date(0).toISOString() });
    t.mock.method(f.kanvil, 'ensureProjectStream', async () => { throw new Error('Archived project stream unavailable'); });
    t.mock.method(f.kanvil, 'tasks', async () => { throw new Error('Archived project snapshot unavailable'); });
    await f.collect();
    assert.equal(f.status().error, null, 'an excluded project does not create a retrying collection warning');
    assert.deepEqual(f.keys(), []);
    const hidden = f.store.sessionTicket('task-7')!;
    assert.equal(hidden.missing, true);
    assert.equal(hidden.refreshError, undefined);
    assert.equal(hidden.refreshedAt, saved.refreshedAt);
    assert.deepEqual(hidden.sources, saved.sources);
    f.projects.unshift({ id: 'FIX', name: 'Fixture', slug: 'FIX' });
    f.store.set('sessionCatalog', 'null');
    f.store.saveSessionTicket({ ...hidden, refreshAfter: new Date(0).toISOString() });
    t.mock.method(f.kanvil, 'ensureProjectStream', async () => {});
    t.mock.method(f.kanvil, 'tasks', async () => f.tasks as any);
    await f.collect();
    assert.deepEqual(f.keys(), ['FIX-7']);
    assert.equal(f.status().error, null);
  });
});

test('missing saved tickets back off and recover without an event, including after restart', async t => {
  for (const realtime of [false, true]) await t.test(`realtime=${realtime}`, async t => {
    const f = collectorFixture(t);
    f.tasks.push(task('task-7', 7), task('task-8', 8));
    f.sessions.push(f.session('s1'));
    f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7 and FIX-8.', 1, AT.reported, 's1')], cursor: null, more: false });
    await f.collect();
    Object.defineProperty(f.kanvil, 'realtime', { value: realtime });
    const saved = f.store.sessionTicket('task-7')!;
    f.tasks.shift();
    f.store.saveSessionTicket({ ...saved, refreshError: 'Kanvil ticket not found or inaccessible', refreshAfter: new Date(0).toISOString() });
    await f.collect();
    assert.deepEqual(f.keys(), ['FIX-8'], 'healthy tickets remain actionable');
    assert.equal(f.status().error, null, 'an old missing-ticket error clears after classification');
    const missing = f.store.sessionTicket('task-7')!;
    assert.equal(missing.missing, true);
    assert.equal(missing.refreshError, undefined);
    assert.equal(missing.refreshedAt, saved.refreshedAt, 'absence is not a successful metadata read');
    assert.deepEqual(missing.sources, saved.sources);
    const reads = f.calls.filter(c => c === 'ticket').length;
    await f.collect();
    assert.equal(f.calls.filter(c => c === 'ticket').length, reads, 'missing tickets wait for the retry deadline');
    f.tasks.unshift(task('task-7', 11, 'OTH', { key: 'OTH-11', title: 'Restored ticket' }));
    f.store.saveSessionTicket({ ...missing, refreshAfter: new Date(Date.now() - 1).toISOString() });
    const reopened = new Store(f.c.stateDir);
    try {
      assert.deepEqual(sessionTicketStatus(f.c, reopened).rows.map(r => r.key), ['FIX-8']);
      await collectSessionTickets(f.c, reopened, f.t3, f.kanvil);
      assert.deepEqual(sessionTicketStatus(f.c, reopened).rows.map(r => r.key), ['FIX-8', 'OTH-11']);
      const recovered = reopened.sessionTicket('task-7')!;
      assert.equal(recovered.missing, undefined);
      assert.equal(recovered.title, 'Restored ticket');
      assert.deepEqual(recovered.sources, saved.sources);
      assert.equal(sessionTicketStatus(f.c, reopened).error, null);
    } finally { reopened.close(); }
  });
});

test('saved-ticket outages keep the last list and the collection error throughout retry backoff', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  const saved = f.store.sessionTicket('task-7')!;
  await httpTracker(t, f, () => { throw new Error('Kanvil request failed (HTTP 503, unavailable)'); });
  f.store.saveSessionTicket({ ...saved, refreshAfter: new Date(0).toISOString() });
  f.longOutage();
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7']);
  assert.equal(f.store.sessionTicket('task-7')!.missing, undefined);
  assert.match(errorText(f.status().error), /Couldn't refresh 1 listed ticket: .*HTTP 503[\s\S]*FIX-7/);
  await f.collect();
  assert.match(errorText(f.status().error), /Couldn't refresh 1 listed ticket: .*HTTP 503[\s\S]*FIX-7/, 'backoff does not clear an unresolved outage');
});

test('task lookup errors without explicit absence remain retryable', async t => {
  for (const detail of ['Task not found', 'HTTP 404', 'Unauthorized (UNAUTHORIZED)', 'Forbidden (FORBIDDEN)', 'Connection failed', 'Tool not found', 'Task not found (NOT_FOUND) trailing data']) await t.test(detail, async t => {
    const f = collectorFixture(t);
    f.sessions.push(f.session('s1'));
    f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
    await httpTracker(t, f, () => { throw new Error(detail); });
    await f.collect();
    const pending = f.store.sessionThread('s1')!.pending;
    assert.equal(pending.length, 1, 'the candidate remains available for retry');
    assert.equal(pending[0].attempts, 1);
    assert.ok(pending[0].retryAfter);
    assert.match(errorText(f.status().error), /Couldn't confirm 1 reported ticket[\s\S]*FIX-7/);
  });
});

test('reports across projects become one row per confirmed task, in priority order, with their provenance', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-3', 3, 'OTH', { status: 'todo', priority: 'urgent' }), task('task-9', 9, 'FIX', { priority: 'low' }), task('task-2', 2, 'FIX', { createdAt: '2026-02-01T00:00:00.000Z' }));
  f.labels.set('task-7', ['feat', 'web']);
  f.sessions.push(f.session('s1'), f.session('s2', { title: 'Second session' }), f.session('child', { lineage: { parentThreadId: 's1', relationshipToParent: 'subagent' } }), f.session('gone', { deletedAt: AT.threadEnd }));
  f.bounded.set('s1', { items: [
    message('u1', 'user_message', 'Create FIX-1 and FIX-9 please.', 1, AT.threadStart, 's1'),
    message('a1', 'assistant_message', `Created FIX-7 and [OTH-3](${LINK('task-3')}).\n\nFIX-2 was created last month and stays as is.`, 2, AT.reported, 's1'),
    message('a2', 'assistant_message', 'Created FIX-2 just now.', 3, AT.reported, 's1'),
    message('x1', 'assistant_message', 'Created FIX-9.', 4, AT.reported, 'another-thread'),
  ], cursor: null, more: false });
  f.bounded.set('s2', { items: [message('b1', 'assistant_message', 'Filed FIX-7 (duplicate report) and FIX-9.', 1, AT.reported, 's2')], cursor: null, more: false });
  f.bounded.set('child', { items: [message('c1', 'assistant_message', 'Created FIX-9.', 1, AT.reported, 'child')], cursor: null, more: false });
  await f.drain();
  const s = f.status();
  assert.deepEqual(s.rows.map(r => [r.key, r.priority, r.project, r.unavailable]), [['OTH-3', 'urgent', 'Other', 'Project not configured in Factory'], ['FIX-7', 'high', 'Fixture', null], ['FIX-9', 'low', 'Fixture', null]]);
  assert.deepEqual(s.rows[1].labels, ['feat', 'web']);
  assert.deepEqual(s.rows[1].sources.map(x => `${x.threadId}/${x.messageId}`), ['s1/message-a1', 's2/message-b1'], 'a duplicate report adds provenance, not a row');
  assert.deepEqual(s.rows[2].sources.map(x => x.threadId), ['s2'], 'user prompts, inherited items and subagent threads are not evidence');
  assert.equal(f.store.sessionTickets().some(r => r.key === 'FIX-2'), false, 'a ticket created before the session is only mentioned');
  assert.equal(s.error, null);
  assert.deepEqual(f.store.events(10).filter(e => e.kind === 'session.ticket').map(e => e.text).toSorted(), ['FIX-7 was created in session Session s1', 'FIX-9 was created in session Second session', 'OTH-3 was created in session Session s1']);
  const reads = f.calls.filter(x => x.includes('/bounded')).length;
  await f.drain();
  assert.equal(f.calls.filter(x => x.includes('/bounded')).length, reads, 'unchanged sessions are not re-read');
});

test('backfill follows history past the bounded window and catch-up covers downtime longer than one window', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  f.sessions.push(f.session('s1'));
  const chatter = (from: number, count: number, thread = 's1') => Array.from({ length: count }, (_, i) => message(`m${from + i}`, 'assistant_message', `Working on step ${from + i}.`, from + i, AT.reported, thread));
  f.bounded.set('s1', { items: chatter(10, 3), cursor: 'older-1', more: true });
  f.history.set('older-1', { items: [message('old-report', 'assistant_message', 'Created FIX-7.', 5, AT.reported, 's1'), ...chatter(6, 4)], cursor: 'older-2', more: true });
  f.history.set('older-2', { items: chatter(1, 4), cursor: null, more: false });
  assert.equal(await f.collect({ reads: 1 }), true, 'a bounded batch reports remaining work');
  assert.deepEqual(f.keys(), [], 'the first window alone has no report');
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7'], 'backfill reaches the report behind the window');
  assert.equal(f.store.sessionThread('s1')?.lastOrdinal, 12);
  // Downtime: the session gains more messages than one window holds, with a report among the ones the window no longer shows.
  f.sessions[0] = f.session('s1', { updatedAt: '2026-03-01T12:00:00.000Z' });
  f.bounded.set('s1', { items: chatter(30, 3), cursor: 'catch-1', more: true });
  f.history.set('catch-1', { items: [message('new-report', 'assistant_message', 'Created FIX-8.', 20, AT.reported, 's1'), ...chatter(21, 9)], cursor: 'catch-2', more: true });
  f.history.set('catch-2', { items: [...chatter(10, 3), ...chatter(13, 7)], cursor: 'older-1', more: true });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'catch-up walks back to the last seen turn and stops there');
  assert.equal(f.calls.includes('/api/orchestration/threads/s1/history?cursor=older-1&view=activity'), true);
  assert.equal(f.calls.filter(x => x.endsWith('cursor=older-1&view=activity')).length, 1, 'already seen pages are not read again');
});

test('a failed read or lookup is retried without losing candidates, duplicating rows or hiding the last list', async t => {
  const f = collectorFixture(t);
  f.store.saveSessionThread({ id: 's1', projectId: 'FIX', title: 'Session s1', createdAt: AT.threadStart, pending: [], upstreamReview: false }); // origin already classified for this retry scenario
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 10, AT.reported, 's1')], cursor: 'older-1', more: true });
  f.history.set('older-1', { items: [message('a0', 'assistant_message', 'Created FIX-8.', 1, AT.reported, 's1')], cursor: null, more: false });
  f.failing.add('ticketByKey');
  f.longOutage();
  await f.collect();
  assert.deepEqual(f.keys(), [], 'a failed confirmation lists nothing');
  assert.match(errorText(f.status().error), /Couldn't confirm 1 reported ticket[\s\S]*FIX-7/);
  const pending = f.store.sessionThread('s1')!.pending;
  assert.equal(pending.length, 1); assert.equal(pending[0].attempts, 1); assert.ok(pending[0].retryAfter);
  await f.collect({ reads: 0 });
  assert.match(errorText(f.status().error), /Couldn't confirm 1 reported ticket[\s\S]*FIX-7/, 'an unresolved lookup failure stays visible before its retry is due');
  pending[0].retryAfter = '2000-01-01T00:00:00.000Z'; f.store.saveSessionThread({ ...f.store.sessionThread('s1')!, pending });
  f.failing.add('/api/orchestration/threads/s1/history?cursor=older-1&view=activity');
  f.longOutage();
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7'], 'the retried lookup succeeds while the page read fails');
  assert.match(errorText(f.status().error), /Couldn't read 1 T3 session/);
  assert.deepEqual(f.store.sessionThread('s1')!.backfill?.cursor, 'older-1', 'an interrupted page is read again from the same cursor');
  await f.collect();
  assert.equal(f.calls.filter(x => x.endsWith('cursor=older-1&view=activity')).length, 1, 'the failed page waits for its retry deadline');
  const { retryAfter, ...rested } = f.store.sessionThread('s1')!; assert.ok(retryAfter); f.store.saveSessionThread(rested); // the deadline passes
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8']);
  assert.equal(f.status().error, null, 'a clean batch clears the failure');
  assert.equal(f.store.sessionTickets().length, 2);
  f.failing.add('/api/orchestration/shell');
  f.longOutage();
  await f.collect();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'a failed session listing keeps the known list');
  assert.match(errorText(f.status().error), /Couldn't list T3 sessions/);
});

test('dismissal is a tombstone that rescans, other sessions and a reopened store respect, and the tracker is untouched', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7']);
  assert.deepEqual(dismissSessionTicket(f.store, 'task-7'), { ok: true, taskId: 'task-7' });
  assert.throws(() => dismissSessionTicket(f.store, 'unknown'), /not on the session list/);
  assert.deepEqual(f.keys(), []);
  f.sessions.push(f.session('s2'));
  f.bounded.set('s2', { items: [message('b1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's2')], cursor: null, more: false });
  await f.drain();
  assert.deepEqual(f.keys(), [], 'another session reporting the same ticket does not bring it back');
  assert.equal(f.store.sessionTicket('task-7')?.sources.length, 2, 'provenance still accrues on the tombstone');
  const reopened = new Store(f.c.stateDir);
  try { assert.deepEqual(sessionTicketStatus(f.c, reopened).rows, []); } finally { reopened.close(); }
  assert.deepEqual(f.calls.filter(x => !x.startsWith('/') && !['projects', 'columns', 'ticket', 'ticketByKey', 'labels'].includes(x)), [], 'collection and dismissal only read the tracker');
  assert.equal(f.store.events(5)[0].text, 'FIX-7 was removed from Session tickets');
});

test('only a confirmed Factory start consumes an entry, including starts made elsewhere, and status transitions follow the tracker', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-8', 8));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7 and FIX-8.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8']);
  const job = (state: 'dispatching' | 'running' | 'complete', reason: string, taskId = 'task-7') => ({ id: `job-${taskId}`, kind: 'ticket' as const, projectId: 'FIX', taskId, ticketKey: 'FIX-7', threadId: 'thread', messageId: 'message', createdAt: AT.reported, state, reason, lastPersonalActivity: null, reportPath: join(f.dir, 'report'), command: null, prUrls: [], completedAt: null });
  // A run that cannot start yet waits as a queued plan: the ticket leaves the list without being consumed.
  const queued = { id: 'queued-8', queued: true, createdAt: AT.reported, target: { id: 'task-8', key: 'FIX-8', title: 'Eight', projectId: 'FIX', status: 'todo', priority: 'none', createdAt: AT.reported, runnable: true, blockedBy: [], done: false }, tickets: [], model: 'auto', overrideLimits: [], state: 'active' as const };
  f.store.savePlan(queued);
  assert.deepEqual(f.keys(), ['FIX-7'], 'a queued run takes its ticket off the list');
  f.store.savePlan({ ...queued, state: 'cancelled' });
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'cancelling it lists the ticket again');
  f.store.save(job('dispatching', 'Dispatch prepared'));
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'FIX-8'], 'a prepared dispatch is not a confirmed start');
  assert.equal(f.store.sessionTicket('task-7')?.consumed, undefined);
  f.store.save(job('dispatching', 'T3 accepted dispatch'));
  assert.deepEqual(f.keys(), ['FIX-8'], 'an accepted launch leaves the list at once');
  await f.drain();
  assert.equal(f.store.sessionTicket('task-7')?.consumed?.jobId, 'job-task-7', 'the collector records the consumption');
  f.store.save({ ...job('complete', 'Done'), completedAt: AT.threadEnd });
  f.tasks[0] = task('task-7', 7, 'FIX', { status: 'todo' });
  for (const row of f.store.sessionTickets()) f.store.saveSessionTicket({ ...row, refreshedAt: '2000-01-01T00:00:00.000Z', refreshAfter: '2000-01-01T00:00:00.000Z' });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-8'], 'a consumed entry stays consumed after its run finishes and the ticket returns to ready');
  // Tracker status drives membership for the remaining entry; a failed refresh keeps the old reading and says so.
  const refresh = async (status: string) => { f.tasks[1] = task('task-8', 8, 'FIX', { status }); f.store.saveSessionTicket({ ...f.store.sessionTicket('task-8')!, refreshedAt: '2000-01-01T00:00:00.000Z', refreshAfter: '2000-01-01T00:00:00.000Z' }); await f.drain(); };
  await refresh('in-progress'); assert.deepEqual(f.keys(), [], 'in-progress tickets are hidden');
  await refresh('todo'); assert.deepEqual(f.keys(), ['FIX-8'], 'a ticket back in the ready column returns');
  f.failing.add('ticket'); await refresh('done');
  const stale = f.status().rows[0];
  assert.equal(stale.key, 'FIX-8'); assert.match(stale.refreshError ?? '', /ticket failed/); assert.equal(stale.refreshedAt, '2000-01-01T00:00:00.000Z', 'a failed read is not presented as fresh');
  await refresh('done'); assert.deepEqual(f.keys(), [], 'completed tickets leave the list');
});

test('failed refreshes back off instead of looping, and rows behind them still get their turn', async t => {
  const f = collectorFixture(t);
  const keys = Array.from({ length: 12 }, (_, i) => i + 1);
  for (const n of keys) f.tasks.push(task(`task-${n}`, n));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', `Created ${keys.map(n => `FIX-${n}`).join(', ')}.`, 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  assert.equal(f.keys().length, 12);
  for (const row of f.store.sessionTickets()) f.store.saveSessionTicket({ ...row, refreshedAt: '2000-01-01T00:00:00.000Z', refreshAfter: '2000-01-01T00:00:00.000Z' });
  const failing = () => { f.failing.add('ticket'); };
  mockTracker(t, f.kanvil, async (name: string, args: Record<string, unknown>) => { f.calls.push(name); if (name === 'ticket') throw new Error('Kanvil ticket failed; check its authenticated connection'); if (name === 'labels') return []; throw new Error(name); });
  failing();
  const reads = () => f.calls.filter(x => x === 'ticket').length;
  assert.equal(await f.collect(), true, 'two rows remain due after the first ten failures');
  assert.equal(reads(), 10);
  assert.equal(await f.collect(), false, 'the remaining rows are tried once and nothing else is due');
  assert.equal(reads(), 12, 'every stale row got one attempt; failed rows wait for their retry deadline');
  assert.equal(await f.collect(), false);
  assert.equal(reads(), 12, 'a tracker outage does not loop on the same rows');
  assert.ok(f.store.sessionTickets().every(r => r.refreshError && r.refreshedAt === '2000-01-01T00:00:00.000Z'), 'failed rows keep their honest last read and the error');
});

test('a tracker outage stops the batch at its first failure and stays quiet until it outlasts the grace period', async t => {
  const f = collectorFixture(t);
  const keys = Array.from({ length: 12 }, (_, i) => i + 1);
  for (const n of keys) f.tasks.push(task(`task-${n}`, n));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', `Created ${keys.map(n => `FIX-${n}`).join(', ')}.`, 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  for (const row of f.store.sessionTickets()) f.store.saveSessionTicket({ ...row, refreshedAt: '2000-01-01T00:00:00.000Z', refreshAfter: '2000-01-01T00:00:00.000Z' });
  mockTracker(t, f.kanvil, async (name: string) => { f.calls.push(name); if (name === 'ticket') throw new Error('kanvil.read failed after 62ms: [unclassified]: Kanvil request failed (HTTP 503, unclassified)'); if (name === 'labels') return []; throw new Error(name); });
  const reads = () => f.calls.filter(x => x === 'ticket').length;
  assert.equal(await f.collect(), false, 'an outage does not schedule another batch straight away');
  assert.equal(reads(), 1, 'the remaining rows are not read into the same outage');
  assert.equal(f.status().error, null, 'a fresh outage is not a notice');
  assert.equal(f.store.sessionTickets().filter(r => r.refreshError).length, 1, 'only the attempted row records the failure');
  f.longOutage();
  await f.collect();
  assert.equal(reads(), 2);
  assert.match(errorText(f.status().error), /Couldn't refresh 1 listed ticket: .*HTTP 503/, 'an outage past the grace period is shown');
});

test('a collection batch that cannot start still records the failure for the page', { timeout: 20000 }, async t => {
  const f = serviceFixture(t);
  t.mock.method(Kanvil.prototype, 'connect', async () => { throw new Error('Kanvil MCP process exited'); });
  const service = new FactoryService(f.path);
  try {
    await service.start();
    const published = await f.until(s => s.sessionTickets?.error);
    assert.match(errorText(published.sessionTickets?.error), /Kanvil MCP process exited/, 'a setup failure reaches status.sessionTickets.error');
  } finally { await service.stop(); }
});

test('a reference to a project the cached catalog does not know forces one fresh catalog read before it is dropped', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7']);
  // A project created after the catalog was cached, and a ticket in it reported by a new session.
  f.projects.push({ id: 'NEW', name: 'Newcomer', slug: 'NEW' });
  f.tasks.push(task('task-n1', 1, 'NEW', { status: 'todo' }), task('task-n2', 2, 'NEW', { status: 'todo', priority: 'low' }));
  f.sessions.push(f.session('s2'));
  f.bounded.set('s2', { items: [message('b1', 'assistant_message', `Created NEW-1 and [NEW-2](${LINK('task-n2')}); the SHA-256 digest is unchanged.`, 1, AT.reported, 's2')], cursor: null, more: false });
  const catalogReads = () => f.calls.filter(x => x === 'projects').length;
  const before = catalogReads();
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7', 'NEW-1', 'NEW-2'], 'tickets in a newly listed project are kept');
  assert.equal(catalogReads(), before + 1, 'one uncached catalog read per batch, not one per miss');
  assert.deepEqual(f.store.sessionThread('s2')?.pending, [], 'a key that is still not a project after the refresh is dropped, not retried');
});

test('failed session reads back off before the batch continues, so an outage neither loops nor starves later sessions', async t => {
  const f = collectorFixture(t);
  for (let n = 1; n <= 9; n++) { f.sessions.push(f.session(`s${n}`)); f.down.add(`/api/orchestration/threads/s${n}/bounded`); }
  f.longOutage();
  const reads = () => f.calls.filter(x => x.endsWith('/bounded')).length;
  assert.equal(await f.collect(), true, 'the ninth session is still unread after eight failed reads');
  assert.equal(reads(), 8);
  assert.equal(await f.collect(), false, 'the ninth session gets its read while the failed eight wait for their retry deadline');
  assert.equal(reads(), 9);
  assert.equal(await f.collect(), false);
  assert.equal(reads(), 9, 'a T3 outage does not loop on the same sessions');
  assert.match(errorText(f.status().error), /Couldn't read 1 T3 session/);
  assert.ok(f.store.sessionThreads().every(r => r.retryAfter && r.updatedAt === undefined), 'failed sessions keep no progress and carry a retry deadline');
  f.sessions.length = 0;
  await f.collect();
  assert.equal(f.status().error, null, 'failures of sessions T3 no longer lists do not keep the notice up');
});

test('a realtime session-ticket projection refreshes from events rather than the age of its last read', async t => {
  const f = collectorFixture(t);
  Object.defineProperty(f.kanvil, 'realtime', { value: true, configurable: true });
  f.tasks.push(task('task-7', 7)); f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  const row = f.store.sessionTicket('task-7')!;
  f.store.saveSessionTicket({ ...row, refreshAfter: '2000-01-01T00:00:00Z' });
  f.tasks[0].title = 'Changed'; f.calls.length = 0;
  await f.collect();
  assert.ok(!f.calls.includes('ticket'), 'an elapsed fallback timer must not poll Kanvil');
  f.store.saveSessionTicket({ ...f.store.sessionTicket('task-7')!, refreshAfter: new Date(0).toISOString() });
  await f.collect();
  assert.equal(f.store.sessionTicket('task-7')!.title, 'Changed', 'an event invalidation refreshes the saved row');
});

test('session tickets in an unconfigured Kanvil project use the native To do category', async t => {
  const f = collectorFixture(t);
  t.mock.method(f.kanvil, 'columns', async () => [
    { slug: 'backlog', name: 'Backlog', isFinal: false, position: 0 },
    { slug: 'todo', name: 'To do', isFinal: false, position: 0 },
    { slug: 'done', name: 'Done', isFinal: true, position: 0 },
    { slug: 'cancelled', name: 'Cancelled', isFinal: true, position: 0 },
  ]);
  f.tasks.push(task('other-ticket', 3, 'OTH'));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created OTH-3.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  assert.deepEqual(f.keys(), ['OTH-3'], 'the native Backlog category must not hide To do tickets');
  assert.equal(f.status().rows[0].unavailable, 'Project not configured in Factory');
});

test('an event during initial confirmation cannot strand stale session-ticket metadata', async t => {
  const f = collectorFixture(t);
  Object.defineProperty(f.kanvil, 'realtime', { value: true, configurable: true });
  f.tasks.push(task('task-7', 7)); f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  const original = f.kanvil.task.bind(f.kanvil), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let first = true;
  t.mock.method(f.kanvil, 'task', async (id: string, projectId?: string) => {
    const result = await original(id, projectId);
    if (first) { first = false; entered.resolve(); await release.promise; }
    return result;
  });
  const collecting = f.collect(); await entered.promise;
  f.tasks[0].title = 'Changed while confirming'; f.kanvil.revision++;
  release.resolve(); await collecting; await f.drain();
  assert.equal(f.store.sessionTicket('task-7')!.title, 'Changed while confirming', 'a new row must retain an invalidation that arrived before it existed');
});

test('a moved session ticket refreshes current identity and preserves provenance', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7)); f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  const saved = f.store.sessionTicket('task-7')!, original = f.kanvil.task.bind(f.kanvil);
  f.tasks[0] = task('task-7', 11, 'OTH', { key: 'OTH-11', title: 'Moved ticket' });
  t.mock.method(f.kanvil, 'task', async (id: string, projectId?: string) => {
    if (projectId === 'FIX') throw new TicketNotFound('Ticket moved from the source project');
    return original(id, projectId);
  });
  f.store.saveSessionTicket({ ...saved, refreshAfter: new Date(0).toISOString() });
  await f.collect();
  const moved = f.store.sessionTicket('task-7')!;
  assert.deepEqual([moved.projectId, moved.key, moved.number, moved.title], ['OTH', 'OTH-11', 11, 'Moved ticket']);
  assert.deepEqual(moved.sources, saved.sources);
});

test('session status preserves native automation readiness from collection through the browser snapshot', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7, 'FIX', { automationReady: true, labels: [] }), task('task-8', 8, 'FIX', { automationReady: false, labels: [{ name: 'sf' }] }));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.\nCreated FIX-8.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.collect();
  const rows = f.status().rows;
  assert.equal(rows.length, 2);
  assert.equal(rows.find(r => r.key === 'FIX-7')?.automationReady, true, 'native ready flag reaches the Session tickets browser snapshot');
  assert.equal(rows.find(r => r.key === 'FIX-8')?.automationReady, false, 'sf label cannot replace native false readiness');
});

test('the collection notice names each problem once, in plain words, with its affected tickets and raw cause', () => {
  const stream = 'Kanvil project stream is not synchronized';
  const error = sessionTicketsError(AT.reported, [
    { step: 'confirm', subject: 'mo00', cause: stream },
    { step: 'confirm', subject: 'cfj9', cause: stream },
    { step: 'confirm', subject: 'FIX-7', cause: 'Kanvil project stream unavailable' },
    { step: 'refresh', subject: 'FIX-8', cause: 'HTTP 503' },
    { step: 'refresh', subject: 'FIX-8', cause: 'HTTP 503' },
  ]);
  assert.equal(error.message, "Couldn't confirm 3 reported tickets: Kanvil live updates are reconnecting. Couldn't refresh 1 listed ticket: HTTP 503");
  assert.deepEqual(error.problems, [
    { title: "Couldn't confirm 3 reported tickets", cause: 'Kanvil live updates are reconnecting', raw: [stream, 'Kanvil project stream unavailable'], subjects: ['mo00', 'cfj9', 'FIX-7'] },
    { title: "Couldn't refresh 1 listed ticket", cause: 'HTTP 503', raw: [], subjects: ['FIX-8'] },
  ]);
});

test('an idle batch reads no session history or job payloads and picks up cross-connection changes', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  for (const id of ['s1', 's2', 's3']) {
    f.sessions.push(f.session(id));
    f.bounded.set(id, { items: [message(`a-${id}`, 'assistant_message', id === 's1' ? 'Created FIX-7.' : 'Nothing filed.', 1, AT.reported, id)], cursor: null, more: false });
  }
  await f.drain();
  assert.deepEqual(f.keys(), ['FIX-7']);
  const writer = new Store(f.c.stateDir);
  t.after(() => writer.close());
  const reads = Object.fromEntries((['sessionThreads', 'sessionThread', 'sessionTickets', 'sessionTicket', 'jobs', 'jobSummaries'] as const).map(name => [name, t.mock.method(f.store, name)]));
  assert.equal(await f.collect(), false);
  assert.deepEqual(Object.fromEntries(Object.entries(reads).map(([name, spy]) => [name, spy.mock.callCount()])),
    { sessionThreads: 0, sessionThread: 0, sessionTickets: 0, sessionTicket: 0, jobs: 0, jobSummaries: 0 });
  assert.deepEqual(f.keys(), ['FIX-7'], 'the idle batch keeps the list');
  const row = writer.sessionTicket('task-7')!;
  writer.saveSessionTicket({ ...row, refreshAfter: new Date(0).toISOString() });
  f.tasks[0].title = 'Updated after reconnect';
  await f.collect();
  assert.equal(writer.sessionTicket('task-7')?.title, 'Updated after reconnect');
  writer.saveSessionTicket({ ...row, dismissedAt: AT.reported });
  await f.collect();
  assert.deepEqual(f.keys(), []);
});

test('a ticket confirmed in a batch is consumed by its launched job in the same batch, and a prepared or unknown dispatch does not consume', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7), task('task-8', 8), task('task-9', 9));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7, FIX-8 and FIX-9.', 1, AT.reported, 's1')], cursor: null, more: false });
  const job = (taskId: string, n: number, reason: string) => ({ id: `job-${taskId}-${n}`, kind: 'ticket' as const, projectId: 'FIX', taskId, ticketKey: taskId, threadId: `thread-${n}`, messageId: 'message', createdAt: AT.reported, state: 'dispatching' as const, reason, lastPersonalActivity: null, reportPath: join(f.dir, 'report'), command: null, prUrls: [], completedAt: null });
  f.store.save(job('task-7', 2, 'T3 accepted dispatch'));
  f.store.save({ ...job('task-7', 3, 'Finished'), state: 'dismissed' });
  f.store.save(job('task-8', 4, 'Dispatch prepared'));
  f.store.save(job('task-9', 5, 'Dispatch outcome unknown; retain the execution slot until T3 can be reconciled'));
  await f.collect();
  assert.equal(f.store.sessionTicket('task-7')?.consumed?.jobId, 'job-task-7-2', 'the launched job consumes the ticket confirmed in the same batch');
  assert.equal(f.store.sessionTicket('task-8')?.consumed, undefined, 'a prepared dispatch does not consume');
  assert.equal(f.store.sessionTicket('task-9')?.consumed, undefined, 'an unknown dispatch outcome does not consume');

  let reads = 0;
  const jobs = Array.from({ length: 500 }, (_, i) => ({
    ...job('fixture', i, 'T3 accepted dispatch'),
    get taskId() { reads++; return 'ticket-' + i; },
  }));
  const started = startedTickets({ ticketLaunches: () => jobs, plans: () => [] });
  for (let i = 0; i < jobs.length; i++) assert.equal(started('ticket-' + i), true);
  assert.equal(reads, jobs.length, 'read each launch identity once for the whole list');
});

test('a row dismissed by another writer while its refresh reads the tracker is not rewritten', async t => {
  const f = collectorFixture(t);
  f.tasks.push(task('task-7', 7));
  f.sessions.push(f.session('s1'));
  f.bounded.set('s1', { items: [message('a1', 'assistant_message', 'Created FIX-7.', 1, AT.reported, 's1')], cursor: null, more: false });
  await f.drain();
  f.store.saveSessionTicket({ ...f.store.sessionTicket('task-7')!, refreshedAt: '2000-01-01T00:00:00.000Z', refreshAfter: '2000-01-01T00:00:00.000Z' });
  f.tasks[0] = task('task-7', 7, 'FIX', { title: 'Renamed' });
  const other = new Store(f.c.stateDir);
  t.after(() => other.close());
  const read = f.kanvil.task.bind(f.kanvil);
  t.mock.method(f.kanvil, 'task', async (...args: Parameters<typeof read>) => { const found = await read(...args); dismissSessionTicket(other, 'task-7'); return found; });
  await f.collect();
  const row = f.store.sessionTicket('task-7')!;
  assert.ok(row.dismissedAt, 'the dismissal stands');
  assert.equal(row.title, 'Ticket 7', 'the dismissed row is not rewritten with the refresh');
  assert.equal(row.refreshedAt, '2000-01-01T00:00:00.000Z');
});

test('T3 sessions are the same top-level, undeleted threads on the persistent and the one-shot client', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-sessions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const credentialFile = join(dir, 'credential');
  writeFileSync(credentialFile, JSON.stringify({ token: 'fixture-token' }));
  const threads = [v2Thread({ id: 'active', title: 'Active' }), v2Thread({ id: 'deleted', deletedAt: AT.threadEnd }),
    v2Thread({ id: 'subagent', lineage: { parentThreadId: 'active', relationshipToParent: 'subagent' } })];
  const archivedThreads = [v2Thread({ id: 'archived', title: 'Archived', archivedAt: AT.threadEnd })];
  const shell = { schemaVersion: 2, snapshotSequence: 1, threads, archivedThreads, projects: [] };
  const fields = (sessions: { id: string; projectId: string; title: string; createdAt: string; updatedAt: string }[]) => sessions.map(({ id, projectId, title, createdAt, updatedAt }) => ({ id, projectId, title, createdAt, updatedAt }));
  const results = [];
  for (const persistent of [true, false]) {
    const client = new T3({ url: 'http://127.0.0.1:3773', credentialFile }, { persistent });
    t.mock.method(client, 'request', async (route: string) => { assert.equal(route, '/api/orchestration/shell'); return structuredClone(shell); });
    results.push(fields(await client.sessions()));
  }
  assert.deepEqual(results[0]!.map(s => s.id), ['active', 'archived'], 'deleted and subagent threads are not sessions');
  assert.deepEqual(results[0], results[1]);
});
