import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { recoverOperation } from '../src/manual-request.ts';
import * as stores from '../src/store.ts';
import type { Job } from '../src/store.ts';

const { Store } = stores;
type Store = stores.Store;
const assignedBranch = (job: Partial<Job>) => stores.assignedBranch(job);

const job = (id: string, command?: unknown): Job => ({ id, kind: 'ticket', projectId: 'project', taskId: null, ticketKey: 'FIX-1', threadId: `thread-${id}`, messageId: 'message', createdAt: '2026-01-01T00:00:00Z',
  state: 'complete', reason: 'Fixture', lastPersonalActivity: null, reportPath: '/missing.json', prUrls: [], completedAt: '2026-01-02T00:00:00Z', ...command === undefined ? {} : { command } });
const launch = { commandId: 'c', workspaceStrategy: { type: 'worktree', branch: 'feat/FIX-1-factory-new' }, initialMessage: { text: 'prompt' } };
const legacy = { bootstrap: { prepareWorktree: { branch: 'fix/FIX-2-factory-old' } } };
const listReads = (store: Store) => [store.jobs(), store.jobSummaries(), store.activeJobs(), store.finishedJobs(), store.recentJobs(), store.history()].flat();
const fixture = (t: test.TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
test('history includes later commits tied at the cursor without advancing for cleanup', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  store.save(job('first'));
  const cursor = store.historySince(0).changed;
  store.save(job('second'));
  store.archiveJob(job('archive'));
  store.save({ ...job('older'), completedAt: null, workspaceCleanedAt: '2026-01-03T00:00:00Z' });
  const delta = store.historySince(cursor);
  assert.deepEqual(delta.jobs.map(row => row.id).sort(), ['archive', 'first', 'second']);
  assert.equal(delta.changed, cursor);
});

test('an offline web dispatch keeps its claim across other requests in the same process', t => {
  const dir = fixture(t), writer = new Store(dir), reader = new Store(dir), next = new Store(dir);
  t.after(() => { writer.close(); reader.close(); next.close(); });
  assert.ok(writer.claim());
  reader.close();
  assert.equal(next.claim(), false, 'another request must wait for the dispatch');
  writer.close();
  assert.ok(next.claim());
});

// A database as the previous schema wrote it: each command inside its job row and no job_commands table.
function oldDatabase(dir: string) {
  const store = new Store(dir);
  const insert = store.db.prepare('INSERT INTO jobs VALUES(?,?,?)'), archive = store.db.prepare('INSERT INTO job_history VALUES(?,?)');
  insert.run('new', null, JSON.stringify(job('new', launch)));
  insert.run('legacy', null, JSON.stringify(job('legacy', legacy)));
  insert.run('discovery', null, JSON.stringify(job('discovery', { initialMessage: { text: 'no branch' } })));
  insert.run('bare', null, JSON.stringify(job('bare')));
  archive.run('archived', JSON.stringify({ ...job('archived', legacy), historyOnly: true }));
  store.db.exec("DROP TABLE IF EXISTS job_commands; DELETE FROM metadata WHERE key = 'jobCommandsVersion'");
  assert.equal(store.db.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode, 'delete');
  store.close();
}
const snapshot = (store: Store) => ({
  jobs: store.db.prepare('SELECT id, data FROM jobs ORDER BY id').all(),
  history: store.db.prepare('SELECT id, data FROM job_history ORDER BY id').all(),
  commands: store.db.prepare('SELECT id, data FROM job_commands ORDER BY id').all(),
});

test('list reads omit the command that a read by ID returns, for live and history rows', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  store.save(job('live', launch));
  store.archiveJob(job('archived', legacy));
  assert.ok(listReads(store).length >= 6);
  assert.ok(listReads(store).every(row => !('command' in row)), 'no list read returns a command');
  assert.equal(store.db.prepare("SELECT count(*) AS n FROM jobs WHERE json_extract(data, '$.command') IS NOT NULL").get()!.n, 0, 'the job row stores no command');
  assert.deepEqual(store.job('live')?.command, launch);
  assert.deepEqual(store.job('archived')?.command, legacy);
  assert.equal(assignedBranch(store.jobs()[0]), 'feat/FIX-1-factory-new', 'a list-read job names its assigned branch');
  assert.equal(assignedBranch(store.history().find(row => row.id === 'archived')!), 'fix/FIX-2-factory-old');
});

test('ticket history searches both task indexes and respects live ownership across task changes', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  store.save({ ...job('duplicate'), taskId: 'current' });
  store.archiveJob({ ...job('duplicate'), taskId: 'previous' });
  store.archiveJob({ ...job('prior'), taskId: 'previous' });
  const prepared = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.history('previous').map(j => j.id), ['prior']);
  const sql = prepared.mock.calls[0]!.arguments[0];
  const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all('previous', 'previous').map(r => r.detail).join(' ');
  assert.match(plan, /SEARCH job_history USING INDEX archived_task_history/);
  assert.match(plan, /SEARCH jobs USING INDEX jobs_task_history/);
});

test('saving a progress change leaves the stored command alone', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  store.save(job('live', launch));
  store.db.exec(`CREATE TABLE command_writes(n INTEGER); CREATE TEMP TRIGGER count_insert AFTER INSERT ON job_commands BEGIN INSERT INTO command_writes VALUES(1); END;
    CREATE TEMP TRIGGER count_update AFTER UPDATE ON job_commands BEGIN INSERT INTO command_writes VALUES(1); END;`);
  store.save({ ...store.jobs()[0], lastExecutionAt: '2026-01-03T00:00:00Z' });
  store.save({ ...store.job('live')!, lastExecutionAt: '2026-01-04T00:00:00Z' });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM command_writes').get()!.n, 0);
  assert.deepEqual(store.job('live')?.command, launch, 'a list-read save keeps the command');
  assert.equal(store.job('live')?.lastExecutionAt, '2026-01-04T00:00:00Z');
});

test('opening an old database moves each command beside its job once and records its branch', t => {
  const dir = fixture(t);
  oldDatabase(dir);
  const store = new Store(dir);
  t.after(() => store.close());
  assert.ok(listReads(store).every(row => !('command' in row)));
  assert.deepEqual(store.job('new')?.command, launch);
  assert.deepEqual(store.job('legacy')?.command, legacy);
  assert.deepEqual(store.job('archived')?.command, legacy);
  assert.equal(store.job('bare')?.command, undefined);
  const branches = Object.fromEntries(store.history().map(row => [row.id, row.branch]));
  assert.deepEqual(branches, { new: 'feat/FIX-1-factory-new', legacy: 'fix/FIX-2-factory-old', archived: 'fix/FIX-2-factory-old', discovery: undefined, bare: undefined });
  const migrated = snapshot(store);
  new Store(dir).close();
  assert.deepEqual(snapshot(store), migrated, 'opening it again changes nothing');
});

test('both stores open when their switches to WAL collide', t => {
  const dir = fixture(t);
  oldDatabase(dir);
  // Hold the writer reservation that the first opener needs to switch journals.
  // Release it only when SQLite has actually refused the second opener's upgrade.
  const { exec } = DatabaseSync.prototype;
  let first: DatabaseSync | undefined;
  const collision = t.mock.method(DatabaseSync.prototype, 'exec', function (this: DatabaseSync, sql: string) {
    if (!first) {
      first = this;
      exec.call(first, 'BEGIN IMMEDIATE');
      const second = new Store(dir);
      t.after(() => second.close());
      assert.equal(second.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
    }
    try { exec.call(this, sql); }
    catch (error) {
      collision.mock.restore();
      exec.call(first, 'ROLLBACK');
      throw error;
    }
  });
  const store = new Store(dir);
  t.after(() => store.close());
  assert.equal(store.db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal');
});

test('two stores opening an old database at once leave one migrated result', async t => {
  const dir = fixture(t);
  oldDatabase(dir);
  // Both workers wait on one shared flag, then construct their Store together.
  const gate = new Int32Array(new SharedArrayBuffer(4)), store = new URL('../src/store.ts', import.meta.url).href;
  const source = `const { workerData } = require('node:worker_threads'); Atomics.wait(workerData.gate, 0, 0);
    import(workerData.store).then(({ Store }) => new Store(workerData.dir).close());`;
  const workers = [0, 1].map(() => new Worker(source, { eval: true, workerData: { gate, store, dir } }));
  const exits = workers.map(worker => new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); }));
  Atomics.store(gate, 0, 1); Atomics.notify(gate, 0);
  assert.deepEqual(await Promise.all(exits), [0, 0]);
  const reader = new Store(dir);
  t.after(() => reader.close());
  assert.deepEqual(snapshot(reader).commands.map(row => row.id), ['archived', 'discovery', 'legacy', 'new']);
  assert.equal(reader.db.prepare("SELECT count(*) AS n FROM jobs WHERE json_extract(data, '$.command') IS NOT NULL").get()!.n, 0);
  assert.deepEqual(reader.job('new')?.command, launch);
  assert.equal(reader.get('jobCommandsVersion'), '1');
});

test('a store opened while another connection holds the migration lock for over a second waits for it', async t => {
  const dir = fixture(t);
  oldDatabase(dir);
  const holder = new DatabaseSync(join(dir, 'state.sqlite'));
  t.after(() => holder.close());
  holder.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
  // SQLite waits in real time, so the worker runs every busy timeout at a twentieth: the ordinary 1 s becomes 50 ms.
  const source = `const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite'), { exec } = DatabaseSync.prototype;
    DatabaseSync.prototype.exec = function (sql) { return exec.call(this, sql.replace(/busy_timeout=(\\d+)/g, (_, ms) => 'busy_timeout=' + ms / 20)); };
    import(workerData.store).then(({ Store }) => { parentPort.postMessage('opening'); new Store(workerData.dir).close(); });`;
  const worker = new Worker(source, { eval: true, workerData: { store: new URL('../src/store.ts', import.meta.url).href, dir } });
  const exit = new Promise((resolve, reject) => { worker.once('error', reject); worker.once('exit', resolve); });
  await new Promise(resolve => worker.once('message', resolve));
  // The lock is released only once writers with the ordinary timeout have given up on it.
  const writer = new DatabaseSync(join(dir, 'state.sqlite'), { timeout: 50 });
  t.after(() => writer.close());
  for (let n = 0; n < 4; n++) assert.throws(() => writer.exec('BEGIN IMMEDIATE'), /database is locked/);
  holder.exec('COMMIT');
  assert.equal(await exit, 0);
});

test('reopening a legacy job source trigger lets save update the indexed source', t => {
  const dir = fixture(t);
  const old = new Store(dir);
  try {
    old.save(job('live'));
    old.db.exec(`
      UPDATE metadata SET value = '1' WHERE key = 'jobSourcesVersion';
      DROP TRIGGER jobs_source_update;
      CREATE TRIGGER jobs_source_update AFTER UPDATE ON jobs
      WHEN json_extract(new.data, '$.kind') IS NOT json_extract(old.data, '$.kind')
        OR json_extract(new.data, '$.threadId') IS NOT json_extract(old.data, '$.threadId')
      BEGIN
        INSERT OR REPLACE INTO job_sources VALUES(new.id, json_extract(new.data, '$.kind'), json_extract(new.data, '$.threadId'));
      END;
    `);
  } finally {
    old.close();
  }

  const reopened = new Store(dir);
  t.after(() => reopened.close());
  assert.doesNotThrow(() => reopened.save({ ...job('live'), threadId: 'replacement' }));
  assert.deepEqual(reopened.jobSources().map(source => ({ ...source })), [{ kind: 'ticket', threadId: 'replacement' }]);
  reopened.save({ ...job('live'), threadId: 'replacement', kind: 'discovery' });
  assert.deepEqual(reopened.jobSources().map(source => ({ ...source })), [{ kind: 'discovery', threadId: 'replacement' }]);
});

test('opening current state skips finished-claim repair and a legacy writer re-arms it', t => {
  const dir = fixture(t), initial = new Store(dir);
  initial.save({ ...job('closed'), taskId: 'old' });
  initial.save({ ...job('active'), state: 'running', taskId: 'live' });
  initial.close();
  const exec = t.mock.method(DatabaseSync.prototype, 'exec');
  const repairs = () => exec.mock.calls.filter(c => /UPDATE jobs SET task_id\s*=\s*NULL/i.test(c.arguments[0])).length;
  const legacyWriter = new Store(dir);
  try {
    assert.equal(repairs(), 0, 'current database should skip the bulk repair');
    legacyWriter.db.exec("UPDATE jobs SET task_id='old' WHERE id='closed'");
  } finally { legacyWriter.close(); }
  const upgraded = new Store(dir);
  try {
    assert.equal(repairs(), 1);
    assert.equal(upgraded.job('closed')?.taskId, 'old');
    assert.deepEqual(upgraded.db.prepare('SELECT task_id FROM jobs ORDER BY id').all().map(r => r.task_id), ['live', null]);
  } finally { upgraded.close(); }
  new Store(dir).close();
  assert.equal(repairs(), 1);
});

test('metadata presence checks use the key index and distinguish the empty sentinel', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  const prepare = t.mock.method(store.db, 'prepare');
  assert.equal(store.hasValue('catalog'), false);
  const sql = prepare.mock.calls[0]!.arguments[0];
  assert.match(String(store.db.prepare('EXPLAIN QUERY PLAN ' + sql).get('catalog')?.detail), /SEARCH metadata USING .*INDEX/);
  store.set('catalog', '');
  assert.equal(store.hasValue('catalog'), false);
  store.set('catalog', 'x'.repeat(100_000));
  assert.equal(store.hasValue('catalog'), true);
});

test('session collection reads changes by position and excludes only live or archived review sources', t => {
  const dir = fixture(t), store = new Store(dir), writer = new Store(dir);
  t.after(() => { writer.close(); store.close(); });
  writer.save(job('ticket'));
  writer.save({ ...job('live'), kind: 'discovery' });
  writer.archiveJob({ ...job('history'), kind: 'upstream' });
  writer.db.exec("INSERT INTO job_sources VALUES('stale','upstream','removed')");
  const prepared = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.jobSources(true).map(j => j.threadId).sort(), ['thread-history', 'thread-live']);
  writer.save({ ...job('live'), threadId: 'changed' });
  assert.deepEqual(store.jobSources(true).map(j => j.threadId), ['thread-history']);
  for (let i = 0; i < 100; i++) writer.saveSessionThread({ id: String(i), title: 'old', projectId: 'p', createdAt: 'at', pending: [] });
  const before = store.sessionBatch();
  writer.saveSessionThread({ ...before.threads.get('1')!, title: 'new' });
  writer.db.exec("DELETE FROM session_threads WHERE id='2'");
  const after = store.sessionBatch();
  assert.equal(before.threads.get('1')!.title, 'old');
  assert.equal(after.threads.get('1')!.title, 'new');
  assert.equal(after.threads.size, 99);
  const sql = prepared.mock.calls.map(call => call.arguments[0]).find(sql => sql.includes('FROM session_changes c'))!;
  assert.equal(store.db.prepare(sql).all(100, 102).length, 2);
  assert.match(store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(100, 102).map(r => r.detail).join(' '), /SEARCH c USING INTEGER PRIMARY KEY/);
});

test('plan membership and capacity retain different history for removed tickets and late launches', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  for (const [id, state, reason] of [
    ['active', 'waiting', 'waiting'], ['late', 'dismissed', stores.UNCONFIRMED_LAUNCH],
    ['retired', 'dismissed', 'closed'], ['early', 'complete', 'done'], ['recent', 'complete', 'done'],
  ] as const) store.save({ ...job(id), taskId: id, state, reason, createdAt: id === 'early' ? '2025-12-31' : '2026-01-01' });
  assert.deepEqual(store.planTaskIds('2026-01-01'), new Set(['active', 'recent']));
  assert.deepEqual(store.jobSummaries('capacity').map(j => j.id), ['active', 'late']);
});

test('request recovery uses indexed matches in stored order', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  for (const id of ['first', 'second']) store.save({ ...job(id), requestId: 'same' });
  const prepared = t.mock.method(store.db, 'prepare');
  assert.equal(store.jobByRequest('same')?.id, 'first');
  assert.equal(store.jobByRequest('missing'), undefined);
  const sql = prepared.mock.calls[0]!.arguments[0];
  assert.match(String(store.db.prepare('EXPLAIN QUERY PLAN ' + sql).get('same')?.detail), /SEARCH jobs USING .*INDEX/);
});

test('legacy run title reads project only IDs and titles across both sources', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  const note = 'x'.repeat(100_000);
  for (const id of ['one', 'two']) store.db.prepare('INSERT INTO session_tickets VALUES(?,?)').run(id, JSON.stringify({ taskId: id, title: id, note }));
  store.db.prepare('INSERT INTO plans VALUES(?,?)').run('plan', JSON.stringify({
    id: 'plan', tickets: [{ id: 'one', title: 'ticket', note }], target: { id: 'one', title: 'target', note },
  }));
  const prepare = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.runTitles(), new Map([['one', 'target'], ['two', 'two']]));
  const queries = prepare.mock.calls.map(call => call.arguments[0]);
  assert.equal(queries.length, 2);
  for (const sql of queries) assert.ok(JSON.stringify(store.db.prepare(sql).all()).length < 500, 'omit unrelated large fields');
});

test('request recovery ranks only matching plans, including saved plan IDs', t => {
  const dir = fixture(t), store = new Store(dir);
  t.after(() => store.close());
  const id = '11111111-1111-4111-8111-111111111111', at = '2026-01-01T00:00:00Z';
  for (const name of ['old', 'saved', 'unrelated']) store.db.prepare('INSERT INTO plans VALUES(?,?)').run(name, JSON.stringify({
    id: name, requestId: name === 'old' ? id : name, state: 'cancelled', tickets: [],
  }));
  store.set('planOrder', JSON.stringify(['saved']));
  const prepared = t.mock.method(store.db, 'prepare');
  const recover = (planId?: string) => recoverOperation(dir, store, { id, state: 'running', input: {}, createdAt: at,
    progress: { phase: 'launching', stage: 'plan', acceptedAt: at, updatedAt: at, deadlineAt: at, planId } }).data.planId;
  assert.equal(recover('saved'), 'saved');
  assert.equal(recover(), 'old');
  store.set('planOrder', '[]');
  assert.equal(recover('saved'), 'old');
  const sql = prepared.mock.calls.map(c => c.arguments[0]).find(q => q.includes('FROM plans'))!;
  const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...Array(sql.split('?').length - 1).fill(id));
  assert.match(plan.map(row => row.detail).join(' '), /SEARCH plans USING .*INDEX/);
});

test('completion order breaks ties by newest row using a partial index without sorting history', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  for (const id of ['first', 'second', 'third']) store.save(job(id));
  store.save({ ...job('earlier'), completedAt: '2026-01-01T12:00:00Z' });
  const prepared = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.finishedJobs(2, 'completed').map(j => j.id), ['second', 'third']);
  const sql = prepared.mock.calls[0].arguments[0];
  const plan = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(2).map(r => r.detail).join(' ');
  assert.doesNotMatch(plan, /TEMP B-TREE|SCAN jobs(?! USING INDEX)/);
  const partial = store.db.prepare("PRAGMA index_list('jobs')").all().filter(row => row.partial);
  assert.ok(partial.some(index => plan.includes('USING INDEX ' + index.name)), plan);
});

test('metadata lookup and pruning search the key range and keep literal suffixes', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  const prefix = 'a%_🦊:';
  for (const key of [prefix, prefix + 'keep', prefix + '🦊', 'a%_🦊;', 'abc🦊:']) store.set(key, key);
  const prepared = t.mock.method(store.db, 'prepare');
  assert.deepEqual(store.values(prefix).sort(), [prefix, prefix + 'keep', prefix + '🦊']);
  store.deleteUnlisted(prefix, ['keep']);
  assert.deepEqual(store.values(prefix), [prefix + 'keep']);
  assert.equal(store.get('a%_🦊;'), 'a%_🦊;');
  const queries = prepared.mock.calls.map(c => c.arguments[0]).slice(0, 2);
  const plans = queries.map(sql => store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(prefix, ...sql.startsWith('DELETE') ? ['[]'] : []).map(row => row.detail).join(' '));
  assert.equal(plans.filter(plan => /SEARCH metadata USING .*INDEX .*key>.*key</.test(plan)).length, 2, plans.join('\n'));
});

test('opening an older ledger prunes empty per-report markers without dropping feedback or unrelated sentinels', t => {
  const dir = fixture(t), db = new DatabaseSync(join(dir, 'state.sqlite'));
  db.exec(`CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    INSERT INTO metadata VALUES('feedback:p:closed', ''), ('triagePlan:old', ''), ('feedback:p:live', '{"version":2}'), ('epicsError', '');`);
  db.close();
  const store = new Store(dir);
  t.after(() => store.close());
  assert.deepEqual(store.values('feedback:'), ['{"version":2}']);
  assert.equal(store.get('triagePlan:old'), null);
  assert.equal(store.get('epicsError'), '');
});

test('workspace and thread indexes select current jobs once in ledger order without commands', t => {
  const store = new Store(fixture(t));
  t.after(() => store.close());
  store.save({ ...job('first', launch), workspaceCleanup: { path: '/tree', branch: 'main', head: 'old' } });
  store.save({ ...job('second'), dismissedWorktreePath: '/tree' });
  store.save(job('third'));
  store.save(job('unrelated'));
  store.archiveJob({ ...job('archive'), dismissedWorktreePath: '/tree', threadId: 'thread-third' });
  const prepared = t.mock.method(store.db, 'prepare');
  const threads = store.jobIdsForThreads(['thread-third', 'thread-first']);
  const paths = store.workspaceJobIds(new Set(['/tree']), path => path);
  assert.deepEqual(paths.sort(), ['first', 'second']);
  const rows = store.jobsByIds([...threads, ...paths, 'missing']);
  assert.deepEqual(rows.map(row => row.id), ['first', 'second', 'third']);
  assert.ok(rows.every(row => !('command' in row)));
  const plans = prepared.mock.calls.map(({ arguments: [sql] }) => store.db.prepare('EXPLAIN QUERY PLAN ' + sql)
    .all(...sql.includes('?') ? ['[]'] : []).map(row => row.detail).join(' '));
  assert.match(plans[0], /SEARCH jobs USING .*jobs_thread/);
  assert.match(plans[1], /USING COVERING INDEX jobs_workspaces/);
  assert.match(plans[2], /SEARCH jobs USING .*INDEX/);
});
