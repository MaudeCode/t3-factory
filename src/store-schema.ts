import type { DatabaseSync } from 'node:sqlite';
import type { Store } from './store.ts';
import type { Job } from './store-types.ts';

export function statementCache(db: DatabaseSync) {
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  return (sql: string) => {
    let statement = statements.get(sql);
    if (!statement) { statement = db.prepare(sql); statements.set(sql, statement); }
    return statement;
  };
}

const commandBranchSql = (at: string) => `CASE WHEN json_type(data, '${at}.bootstrap.prepareWorktree.branch') = 'text' THEN json_extract(data, '${at}.bootstrap.prepareWorktree.branch')
  WHEN json_type(data, '${at}.workspaceStrategy.branch') = 'text' THEN json_extract(data, '${at}.workspaceStrategy.branch') END`;

export const decisionKeys = ['lastDecision', 'upstreamDecision', 'chainDecision'] as const;
// Match the status readers' metadata dependencies. A trailing colon denotes a prefix.
const STATUS_METADATA = {
  ticketKeyRevision: ['ticketKeyRevision'], work: ['serviceWork'], streams: ['streams'],
  decision: decisionKeys, upNext: ['upNext'], plans: ['planOrder'],
  epics: ['epics', 'planOrder'], epicDetailsRevision: ['epicDetailsRevision'], epicsError: ['epicsError'],
  triageStreams: ['triageStreams'], triageDecision: ['triageDecision'], triageReports: ['triageReports'], triageMatches: ['triageMatches'],
  triageResults: ['triagePromoted'], sessionTickets: ['sessionCatalog', 'sessionTickets:'],
  upstreams: ['upstreamReviewed:', 'upstreamLatest:', 'upstreamCandidate:', 'upstreamCheckedAt:', 'upstreamCheckError:'],
  repairs: ['repairWatch:'], discovery: ['discoveryLast:', 'discoveryAfter:'],
  cleanupRevision: ['cleanupCatalog', 'cleanupCatalogRefresh'],
};
const STATUS_TABLES = {
  jobs: ['jobs', 'recent', 'upstreams', 'repairs', 'sessionTickets', 'triageResults'],
  job_history: ['recent', 'sessionTickets'], plans: ['plans', 'epics', 'sessionTickets', 'triageResults'],
  session_tickets: ['sessionTickets'], session_threads: ['sessionTickets'],
  cleanup_actions: ['cleanupRevision'], events: ['journal', 'triageResults'],
};

// Keep the query expressions identical to the ones SQLite indexes.
export const STATE_TEXT: Record<Job['state'], string> = { dispatching: 'is starting', running: 'is running', waiting: 'needs you', complete: 'finished', dismissed: 'was dismissed' };
// Every job state but complete and dismissed, as an SQL list; STATE_TEXT's record type keeps it exhaustive.
export const LIVE_STATES = Object.keys(STATE_TEXT).filter(state => !['complete', 'dismissed'].includes(state)).map(state => `'${state}'`).join(', ');
export const planState = "json_extract(data, '$.state')";
export const planFinished = "julianday(coalesce(json_extract(data, '$.finishedAt'), json_extract(data, '$.createdAt')))";
export const excludedSession = "json_extract(data,'$.upstreamReview') = 1 OR instr(lower(json_extract(data,'$.title')), 'factory discovery:') = 1";
export const refreshableSession = "coalesce(json_extract(data,'$.dismissedAt'),'') = '' AND json_extract(data,'$.consumed') IS NULL";
export const sessionProject = "json_extract(data,'$.projectId')";
export const listedSessionTicket = ["archived", "missing", "dismissedAt", "consumed"].map(key =>
  `coalesce(json_extract(data, '$.${key}'), 0) IN (0, '')`).join(' AND ');
export const UNCONFIRMED_LAUNCH = 'Dismissed because T3 could not confirm the launch';
export const uncleaned = "coalesce(json_extract(data, '$.workspaceCleanedAt'), '') = ''";
export const unsettled = `json_extract(data, '$.state') NOT IN ('complete', 'dismissed') OR ${uncleaned}`;
export const jobThread = "json_extract(data, '$.threadId')";
export const workspacePaths = ["json_extract(data, '$.workspaceCleanup.path')", "json_extract(data, '$.dismissedWorktreePath')", "json_extract(data, '$.thread.worktreePath')"];
export const hasWorkspace = workspacePaths.map(path => `${path} IS NOT NULL`).join(' OR ');
export const jobCompleted = "coalesce(json_extract(data, '$.completedAt'), json_extract(data, '$.dismissedAt'))";
export const terminal = "json_extract(data, '$.state') IN ('complete', 'dismissed')";
export const statusJobs = {
  capacity: `json_extract(data, '$.state') IN (${LIVE_STATES}) OR (json_extract(data, '$.state') = 'dismissed' AND json_extract(data, '$.reason') = '${UNCONFIRMED_LAUNCH}')`,
  upstream: "json_extract(data, '$.upstream') IS NOT NULL",
  repair: "json_extract(data, '$.kind') = 'repair'",
  tickets: "json_extract(data, '$.taskId') IS NOT NULL",
};
// The provider instance a job reserved quota on; jobs from before model selection ran on Claude.
export const jobInstance = "coalesce(json_extract(data, '$.modelSelection.instanceId'), 'claudeAgent')", jobCreated = "json_extract(data, '$.createdAt')";
// A job's last change in milliseconds: the latest of its creation, completion and dismissal. Date.parse's order, so differently written timestamps still compare.
// History deltas rely on writers taking these times in the same synchronous step as Store.save, so change times follow commit order.
export const jobChanged = `max(${['createdAt', 'completedAt', 'dismissedAt'].map(field => `coalesce(round(unixepoch(json_extract(data, '$.${field}'), 'subsec') * 1000), 0)`).join(', ')})`;

const jobValue = (row: string, key: string) => `json_extract(${row}.data, '$.${key}')`;
function statusCondition(table: string, action: string, section: string) {
  const rows = action === 'UPDATE' ? ['old', 'new'] : [action === 'DELETE' ? 'old' : 'new'];
  const either = (condition: (row: string) => string) => rows.map(condition).join(' OR ');
  if (table === 'events' && section === 'triageResults') return either(row => `${row}.kind = 'triage'`);
  if (table !== 'jobs') return '1';
  if (section === 'recent') return either(row => `${jobValue(row, 'state')} IN ('complete', 'dismissed')`);
  if (section === 'upstreams') return either(row => `${jobValue(row, 'upstream')} IS NOT NULL`);
  if (section === 'repairs') return either(row => `${jobValue(row, 'kind')} = 'repair'`);
  if (section === 'sessionTickets' || section === 'triageResults') {
    const started = (row: string) => `CASE WHEN ${jobValue(row, 'state')} <> 'dispatching' OR ${jobValue(row, 'reason')} = 'T3 accepted dispatch' THEN ${jobValue(row, 'taskId')} END`;
    const sources = ['kind', 'threadId'].map(key => `${jobValue('old', key)} IS NOT ${jobValue('new', key)}`);
    if (action !== 'UPDATE') return either(row => `${started(row)} IS NOT NULL OR ${jobValue(row, 'kind')} IN ('upstream', 'discovery')`);
    return [`${started('old')} IS NOT ${started('new')}`, ...(section === 'sessionTickets' ? sources : [])].join(' OR ');
  }
  return '1';
}
const bumpStatus = (section: string, where = '1') =>
  `INSERT INTO revisions SELECT '${section}', 1 WHERE ${where} ON CONFLICT(section) DO UPDATE SET n=n+1;`;

const setupTimeoutMs = 60_000;
const retryWait = new Int32Array(new SharedArrayBuffer(4));

function enableWal(db: DatabaseSync) {
  const deadline = performance.now() + setupTimeoutMs;
  let remaining = setupTimeoutMs;
  for (;;) {
    db.exec(`PRAGMA busy_timeout=${remaining}`);
    try {
      db.exec('PRAGMA journal_mode=WAL');
      return;
    } catch (error) {
      // Concurrent lock upgrades can return SQLITE_BUSY without invoking SQLite's busy handler.
      if ((error as { errcode?: number })?.errcode !== 5) throw error;
      const left = deadline - performance.now();
      if (left <= 0) throw error;
      Atomics.wait(retryWait, 0, 0, Math.min(10, left));
      remaining = Math.floor(deadline - performance.now());
      if (remaining <= 0) throw error;
    }
  }
}

export function initializeSchema(store: Pick<Store, 'db' | 'get' | 'set'>) {
  const { db } = store;
  enableWal(db);
  // Migrations get the full timeout even after a retry. Ordinary writes go back to 1 s at the end.
  db.exec(`PRAGMA busy_timeout=${setupTimeoutMs};
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, task_id TEXT UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_history(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS cleanup_actions(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, time TEXT NOT NULL, kind TEXT NOT NULL, job_id TEXT, text TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS events_job ON events(job_id);
    CREATE TABLE IF NOT EXISTS milestones(job_id TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, occurred_at TEXT NOT NULL, request_id TEXT, run_id TEXT, outcome TEXT, PRIMARY KEY(job_id,id));
    CREATE INDEX IF NOT EXISTS milestones_input ON milestones(job_id,request_id,kind);
    CREATE INDEX IF NOT EXISTS milestones_turn ON milestones(job_id,run_id,kind);
    CREATE TRIGGER IF NOT EXISTS events_retention AFTER INSERT ON events BEGIN DELETE FROM events WHERE id <= new.id - 5000; END;
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_threads(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_tickets(task_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_sources(id TEXT PRIMARY KEY, kind TEXT, thread_id TEXT);
    CREATE INDEX IF NOT EXISTS job_sources_thread ON job_sources(thread_id);
    CREATE TRIGGER IF NOT EXISTS jobs_source_insert AFTER INSERT ON jobs BEGIN
      INSERT OR REPLACE INTO job_sources VALUES(new.id, json_extract(new.data, '$.kind'), json_extract(new.data, '$.threadId')); END;
    CREATE TRIGGER IF NOT EXISTS history_source_insert AFTER INSERT ON job_history BEGIN
      INSERT OR REPLACE INTO job_sources VALUES(new.id, json_extract(new.data, '$.kind'), json_extract(new.data, '$.threadId')); END;
    CREATE INDEX IF NOT EXISTS jobs_recent ON jobs(coalesce(json_extract(data, '$.completedAt'), json_extract(data, '$.dismissedAt'), json_extract(data, '$.createdAt')) DESC) WHERE json_extract(data, '$.state') IN ('complete', 'dismissed');
    CREATE INDEX IF NOT EXISTS history_recent ON job_history(coalesce(json_extract(data, '$.completedAt'), json_extract(data, '$.dismissedAt'), json_extract(data, '$.createdAt')) DESC) WHERE json_extract(data, '$.state') IN ('complete', 'dismissed');
    CREATE TABLE IF NOT EXISTS job_commands(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS job_phase_keys(id TEXT PRIMARY KEY, key TEXT NOT NULL);`);
  // Keep only timing facts the durable milestone receipts do not already cover.
  // The delete trigger also catches journal entries from before this schema was installed.
  db.exec(`CREATE VIEW IF NOT EXISTS timing_journal AS
      SELECT id, job_id, time, kind,
        CASE WHEN kind='job.phase' THEN json_extract(data, '$.phase') END AS phase,
        CASE WHEN kind='thread.run_settled' THEN json_extract(data, '$.outcome') END AS outcome,
        CASE WHEN kind='thread.needs_input' THEN json_extract(data, '$.requestId') END AS request_id
      FROM events WHERE job_id IS NOT NULL AND (kind IN ('job.created','job.phase') OR
        (kind IN ('thread.needs_input','thread.run_settled') AND NOT EXISTS (
          SELECT 1 FROM milestones m WHERE m.job_id=events.job_id AND m.id=json_extract(events.data, '$.milestoneId'))));
    CREATE TABLE IF NOT EXISTS timing_history(id INTEGER PRIMARY KEY, job_id TEXT NOT NULL, time TEXT NOT NULL,
      kind TEXT NOT NULL, phase TEXT, outcome TEXT, request_id TEXT);
    CREATE INDEX IF NOT EXISTS timing_history_job ON timing_history(job_id);
    CREATE TRIGGER IF NOT EXISTS retain_run_timing BEFORE DELETE ON events WHEN old.job_id IS NOT NULL BEGIN
      INSERT INTO timing_history SELECT * FROM timing_journal WHERE id=old.id;
    END;`);
  if (store.get('jobSourcesVersion') !== '2') {
    db.exec('BEGIN IMMEDIATE');
    try {
      const version = store.get('jobSourcesVersion');
      if (version !== '2') {
        if (version !== '1') db.exec(`
          INSERT OR IGNORE INTO job_sources SELECT id, json_extract(data, '$.kind'), json_extract(data, '$.threadId') FROM job_history;
          INSERT OR REPLACE INTO job_sources SELECT id, json_extract(data, '$.kind'), json_extract(data, '$.threadId') FROM jobs;`);
        // The outer jobs upsert can override INSERT OR REPLACE in a trigger.
        db.exec(`
          DROP TRIGGER IF EXISTS jobs_source_update;
          CREATE TRIGGER jobs_source_update AFTER UPDATE ON jobs
          WHEN json_extract(new.data, '$.kind') IS NOT json_extract(old.data, '$.kind')
            OR json_extract(new.data, '$.threadId') IS NOT json_extract(old.data, '$.threadId')
          BEGIN
            INSERT INTO job_sources VALUES(new.id, json_extract(new.data, '$.kind'), json_extract(new.data, '$.threadId'))
            ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, thread_id = excluded.thread_id;
          END;`);
        store.set('jobSourcesVersion', '2');
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  // Older rows carry their command inside the job. Move it beside the job once, recording the branch it assigned.
  // The web, MCP and scheduler processes can open an old database together; the first to take the write lock migrates,
  // and the others wait for it, then see it done. No VACUUM: the freed pages are reused.
  if (store.get('jobCommandsVersion') !== '1') {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (store.get('jobCommandsVersion') !== '1') {
        for (const table of ['jobs', 'job_history']) db.exec(`
          INSERT OR IGNORE INTO job_commands SELECT id, json_quote(json_extract(data, '$.command')) FROM ${table} WHERE json_type(data, '$.command') IS NOT NULL;
          UPDATE ${table} SET data = CASE WHEN json_extract(data, '$.branch') IS NULL AND (${commandBranchSql('$.command')}) IS NOT NULL
            THEN json_set(json_remove(data, '$.command'), '$.branch', ${commandBranchSql('$.command')}) ELSE json_remove(data, '$.command') END
            WHERE json_type(data, '$.command') IS NOT NULL;`);
        store.set('jobCommandsVersion', '1');
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  db.exec('CREATE TABLE IF NOT EXISTS revisions(section TEXT PRIMARY KEY, n INTEGER NOT NULL)');
  for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
    for (const [table, sections] of Object.entries(STATUS_TABLES)) {
      const body = sections.map(section => bumpStatus(section, statusCondition(table, action, section))).join(' ');
      db.exec(`CREATE TRIGGER IF NOT EXISTS status_${table}_${action} AFTER ${action} ON ${table} BEGIN ${body} END`);
    }
    // Runs within Store.set's write, including when an older scheduler still owns the database.
    const row = action === 'DELETE' ? 'old' : 'new';
    const body = Object.entries(STATUS_METADATA).map(([section, keys]) => bumpStatus(section, keys.map(key =>
      key.endsWith(':') ? `substr(${row}.key, 1, ${key.length}) = '${key}'` : `${row}.key = '${key}'`).join(' OR '))).join(' ');
    db.exec(`CREATE TRIGGER IF NOT EXISTS status_metadata_${action} AFTER ${action} ON metadata BEGIN ${body} END`);
    // Count the metadata-only subset separately. Keep the original combined counter for older readers.
    db.exec(`CREATE TRIGGER IF NOT EXISTS session_meta_${action} AFTER ${action} ON metadata
      WHEN ${row}.key GLOB 'sessionTickets:*' BEGIN ${bumpStatus('sessionMeta', '1')} END`);
  }
  // SQLite appends rowid to each index key. A reverse scan gives the newest finish first, then rowid DESC.
  db.exec(`DROP INDEX IF EXISTS jobs_status_unsettled;
    CREATE INDEX IF NOT EXISTS jobs_unsettled ON jobs((${unsettled}), id) WHERE (${unsettled}) = 1;
    CREATE INDEX IF NOT EXISTS jobs_thread ON jobs(${jobThread}, id);
    CREATE INDEX IF NOT EXISTS jobs_workspaces ON jobs(${workspacePaths.join(', ')}, id) WHERE ${hasWorkspace};
    CREATE INDEX IF NOT EXISTS jobs_uncleaned ON jobs((${uncleaned})) WHERE (${uncleaned}) = 1;
    DROP INDEX IF EXISTS jobs_completion_order;
    CREATE INDEX IF NOT EXISTS jobs_terminal_order ON jobs(${jobCompleted}) WHERE ${terminal};
    CREATE INDEX IF NOT EXISTS events_kind ON events(kind);
    CREATE INDEX IF NOT EXISTS plans_state_finish ON plans(${planState}, ${planFinished});
    CREATE INDEX IF NOT EXISTS session_refresh_project ON session_tickets(${sessionProject}) WHERE ${refreshableSession};
    CREATE INDEX IF NOT EXISTS session_exclusions ON session_threads((${excludedSession}));
    CREATE INDEX IF NOT EXISTS session_tickets_visible ON session_tickets((${listedSessionTicket}));
    ${Object.entries(statusJobs).map(([kind, where]) => `CREATE INDEX IF NOT EXISTS jobs_status_${kind} ON jobs((${where}));`).join(' ')}
    CREATE INDEX IF NOT EXISTS plans_request ON plans(json_extract(data,'$.requestId')) WHERE json_extract(data,'$.requestId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS jobs_task_history ON jobs(json_extract(data,'$.taskId'));
    CREATE INDEX IF NOT EXISTS archived_task_history ON job_history(json_extract(data,'$.taskId'));
    CREATE INDEX IF NOT EXISTS jobs_request ON jobs(json_extract(data,'$.requestId')) WHERE json_extract(data,'$.requestId') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS jobs_instance ON jobs(${jobInstance}, ${jobCreated});
    CREATE INDEX IF NOT EXISTS jobs_completed_at ON jobs(${jobCreated}) WHERE json_extract(data,'$.state')='complete';
    CREATE INDEX IF NOT EXISTS jobs_changed ON jobs(${jobChanged});
    CREATE INDEX IF NOT EXISTS history_changed ON job_history(${jobChanged});`);
  if (!store.get('triageTombstonesRemoved')) {
    // Limit the one-time purge to per-report markers. Other settings can legitimately store empty text.
    const remove = db.prepare("DELETE FROM metadata WHERE key GLOB ? AND value = ''");
    for (const prefix of ['triageFailed', 'triagePlan', 'triageOutput', 'triageRecheck', 'ownerApproval', 'matchNote', 'feedback', 'feedbackMatch']) {
      remove.run(prefix + ':*');
    }
    store.set('triageTombstonesRemoved', '1');
  }
  // One position per changed identity, including deletions. No event history or payload copies.
  // The sequence advances in the source write, including writes by another Store.
  db.exec(`CREATE INDEX IF NOT EXISTS job_source_exclusions ON job_sources(kind,thread_id,id)
      WHERE kind IN ('upstream','discovery');
    CREATE TABLE IF NOT EXISTS session_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL, identity TEXT NOT NULL, UNIQUE(source,identity));`);
  for (const [table, key] of [['session_threads', 'id'], ['session_tickets', 'task_id']]) {
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      const row = action === 'DELETE' ? 'old' : 'new';
      db.exec(`CREATE TRIGGER IF NOT EXISTS track_${table}_${action} AFTER ${action} ON ${table}
        BEGIN INSERT INTO session_changes(source,identity) VALUES('${table}',${row}.${key})
        ON CONFLICT(source,identity) DO UPDATE SET seq=excluded.seq; END`);
    }
  }
  // Live-job reads search this index instead of parsing every row. SQLite cannot add a STORED column to an existing
  // table without rebuilding it; the index holds the extracted value either way.
  // The web, MCP and scheduler processes can open an old database together; the first to take the write lock adds the column.
  const hasState = () => db.prepare('PRAGMA table_xinfo(jobs)').all().some(column => column.name === 'state');
  if (!hasState()) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!hasState()) db.exec("ALTER TABLE jobs ADD COLUMN state TEXT GENERATED ALWAYS AS (json_extract(data, '$.state')) VIRTUAL");
      db.exec('CREATE INDEX IF NOT EXISTS jobs_state ON jobs(state); COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  // task_id is the live claim. Completed and dismissed history retain their ticket IDs in data.
  // Store.save already clears these claims. A legacy writer can make repair necessary again.
  if (store.get('finishedClaimsVersion') !== '1') {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (store.get('finishedClaimsVersion') !== '1') {
        for (const action of ['INSERT', 'UPDATE']) {
          db.exec(`CREATE TRIGGER IF NOT EXISTS finished_claim_${action} AFTER ${action} ON jobs
            WHEN new.task_id IS NOT NULL AND new.state IN ('complete', 'dismissed')
            BEGIN DELETE FROM metadata WHERE key='finishedClaimsVersion'; END`);
        }
        db.exec("UPDATE jobs SET task_id = NULL WHERE task_id IS NOT NULL AND state IN ('complete', 'dismissed')");
        store.set('finishedClaimsVersion', '1');
      }
      db.exec('COMMIT');
    } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  }
  db.exec('PRAGMA busy_timeout=1000');
}
