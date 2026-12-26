import { canonicalPath } from './workspace.ts';
import { QUOTA_HOLDS, startedWork, streamReason } from '../web/lib/format.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import {
  initializeSchema, statementCache, uncleaned, unsettled, jobThread, workspacePaths, hasWorkspace, jobCompleted, terminal, decisionKeys, STATE_TEXT, LIVE_STATES, statusJobs, jobInstance, jobCreated, jobChanged,
  planState, planFinished, excludedSession, refreshableSession, sessionProject, listedSessionTicket,
} from './store-schema.ts';
import type {
  CheckDecision, CleanupAction, Decision, DecisionOrigin, FactoryEvent, Job, Plan, PlanTicket, Reservations, SessionThread, SessionTicket,
} from './store-types.ts';

export { UNCONFIRMED_LAUNCH } from './store-schema.ts';
export type {
  Decision, DecisionOrigin, FactoryEvent, Job, Plan, PlanTicket, ReconcileEvidence, Reservations, SessionRef, SessionSource,
  SessionThread, SessionTicket, TicketLaunchBlock,
} from './store-types.ts';

export function cleanupTargetResolved(action: CleanupAction, canonicalTarget: string, canonical = canonicalPath): boolean {
  return action.outcomes.some(o => canonical(o.path) === canonicalTarget && ['confirmed', 'failed'].includes(o.state));
}
// A batch's uncertainty protects only targets that have no confirmed or definitively failed outcome.
export function cleanupActionPending(action: CleanupAction, path: string, canonical = canonicalPath): boolean {
  if (!['requested', 'uncertain'].includes(action.state)) return false;
  const target = canonical(path);
  return action.targets.some(t => canonical(t.path) === target) && !cleanupTargetResolved(action, target, canonical);
}

// Jobs dispatched before protocol v2 stored a turn-start bootstrap; newer ones store the launch input. The migration in
// store-schema.ts reads the same two shapes, in the same order, to record `branch` on older rows.
const commandBranch = z.union([
  z.object({ bootstrap: z.object({ prepareWorktree: z.object({ branch: z.string() }) }) }).transform(c => c.bootstrap.prepareWorktree.branch),
  z.object({ workspaceStrategy: z.object({ branch: z.string() }) }).transform(c => c.workspaceStrategy.branch),
]);
export function assignedBranch(job: Pick<Job, 'branch' | 'command'>): string | undefined {
  if (job.branch) return job.branch;
  const parsed = commandBranch.safeParse(job.command);
  return parsed.success ? parsed.data : undefined;
}

export function jobLabel(job: Pick<Job, 'ticketKey' | 'upstream' | 'repair'>): string {
  return job.ticketKey ?? (job.upstream ? `${job.upstream.name} ${job.upstream.candidate}` : job.repair ? `${job.repair.workflow} run ${job.repair.runId}` : 'Discovery');
}
// Every ticket of a plan, with any target last.
export const planTickets = (plan: Pick<Plan, 'target' | 'tickets'>) => plan.target ? [...plan.tickets, plan.target] : plan.tickets;

export function decisionText(result: { reason: string } & Record<string, unknown>): string {
  if (result.reason === 'dispatched') return `Started ${startedWork(result)} on ${result.model}`;
  if (result.reason === 'error') return `Check failed: ${result.message}`;
  if (result.reason === 'disabled') return 'Automation paused';
  const streams = result.streams as { provider: string; reason: string }[] | undefined;
  if (!streams?.length) return '';
  return streams.map(s => `${s.provider} ${streamReason(s.reason)}`).join('; ');
}

// Metadata that automatic admission reads, beside jobs and plans: the prepared Up next list, plan order, project rotation, discovery cooldowns and upstream/repair source state.
const ADMISSION_KEYS = /^(upNext|planOrder|lastProject)$|^(providerAuth|discoveryAfter|discoveryLast|repairWatch|repairExpect|upstreamReviewed|upstreamLatest|upstreamCandidate|upstreamCheckedAt|upstreamCheckError):/;
// The parts of a job and a plan admission reads. Everything else on a job (reason, the thread snapshot, PR links, progress
// timestamps, cleanup bookkeeping) and a plan's hold notes are display or maintenance: rows still persist them, but they
// leave the revision alone. Time policies that read them run on the quiet-pass deadline.
// ponytail: earlier-work checks (historicalArtifacts) read finished jobs' cleanup and PR fields; a held lane that depends on
// them re-runs within QUIET_RECHECK_SECONDS. Add a field here when an admission reader starts using it.
const JOB_INPUTS = [
  'id', 'state', 'taskId', 'ticketKey', // taskOwners, chainReady, pendingReconcile, upNext, quota reservation IDs, the waiting cap
  'threadId', 'modelSelection', 'providerDriver', // busyProviders, holdsSlot, labelCapacity, modelQuota
  'projectId', 'labels', 'kind', // labelCapacity, discoveryAvailable, repairState
  'upstream', 'repair', 'completedAt', 'dismissedAt', // releaseState, repairState and its cooldown
  'createdAt', // modelQuota freshness, refreshEpicPlan
  'lastPersonalActivity', 'messageId', 'automationMessageIds', // personalActivity
] as const satisfies (keyof Job)[];
const jobInputs = (job: Job) => JSON.stringify(JOB_INPUTS.map(key => job[key]));
const withoutNote = (ticket: PlanTicket) => ({ ...ticket, note: undefined, noteHold: undefined });
const planInputs = (plan: Plan) => JSON.stringify({ ...plan, target: plan.target && withoutNote(plan.target), tickets: plan.tickets.map(withoutNote) });
const newestDecision = (a: CheckDecision, b: CheckDecision) => (b.origin?.sequence ?? 0) - (a.origin?.sequence ?? 0) || b.at.localeCompare(a.at);
function selectDecision(checks: CheckDecision[]): CheckDecision | undefined {
  return checks.filter(check => check.reason === 'error').sort(newestDecision)[0]
    ?? checks.filter(check => check.origin?.manual || !check.origin).sort(newestDecision)[0]
    ?? checks.sort(newestDecision)[0];
}
// With SQLite's BINARY collation, FF sorts after every byte of a valid UTF-8 suffix.
const metadataRange = "key >= ?1 AND key < ?1 || x'ff'";

export class Store {
  db: DatabaseSync;
  /** Changes with every write admission decides from: a job, a plan, an admission key, or a ticket preparation ending. Status, caches and other lanes' state leave it alone. */
  revision = 0;
  private closed = false;
  private claimed = false;
  private readonly statement: ReturnType<typeof statementCache>;
  private readonly locks = new Map<string, Promise<void>>();
  // Ticket locks an admission read found held. Only those move the revision when they go away.
  private readonly observedLocks = new Set<string>();
  onCleanupChange?: () => void;
  // Called after every journal insert; a throwing listener never fails the write.
  private journalWrites = 0;
  onEvent?: (event: FactoryEvent) => void;
  onClose?: () => void;
  constructor(dir: string) {
    mkdirSync(join(dir, 'reports'), { recursive: true, mode: 0o700 });
    const path = join(dir, 'state.sqlite');
    this.db = new DatabaseSync(path);
    this.statement = statementCache(this.db);
    chmodSync(path, 0o600);
    initializeSchema(this);
  }
  // List reads return jobs without their commands, which stay in job_commands; `job(id)` returns one with its command.
  jobs(): Omit<Job, 'command'>[] { return this.jobSummaries(); }
  jobSummaries(...filters: (keyof typeof statusJobs)[]): Omit<Job, 'command'>[] {
    const source = filters.length ? 'jobs WHERE ' + filters.map(filter => `(${statusJobs[filter]}) = 1`).join(' OR ') : 'jobs';
    return this.statement(`SELECT data FROM ${source} ORDER BY rowid`).all().map(row => JSON.parse(row.data as string));
  }
  // Match list-read semantics, including ledger order, when several owners point to the same job.
  jobsByIds(ids: string[]): Omit<Job, 'command'>[] {
    if (!ids.length) return [];
    return this.statement('SELECT data FROM jobs WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid')
      .all(JSON.stringify(ids)).map(row => JSON.parse(row.data as string));
  }
  jobIdsForThreads(ids: string[]): string[] {
    if (!ids.length) return [];
    return this.statement(`SELECT id FROM jobs WHERE ${jobThread} IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)).map(row => row.id as string);
  }
  // A recorded path can be an alias whose target changes after the write. Compare current
  // identities from the covering index, without decoding job bodies or persisting realpaths.
  workspaceJobIds(paths?: ReadonlySet<string>, canonical = canonicalPath): string[] {
    if (paths?.size === 0) return [];
    const ids: string[] = [];
    const rows = this.statement(`SELECT id, ${workspacePaths.join(', ')} FROM jobs INDEXED BY jobs_workspaces WHERE ${hasWorkspace}`);
    for (const row of rows.iterate()) {
      if (!paths || workspacePaths.some(key => row[key] && paths.has(canonical(row[key] as string)))) ids.push(row.id as string);
    }
    return ids;
  }
  // Fetch only the lock identities. The job itself is read once under its lock. UNION keeps
  // a listed thread with unfinished cleanup from being processed twice.
  reconcileJobIds(threadIds: Iterable<string>): string[] {
    return this.statement(`SELECT rowid, id FROM jobs WHERE (${unsettled}) = 1
      UNION SELECT rowid, id FROM jobs WHERE ${jobThread} IN (SELECT value FROM json_each(?))
      ORDER BY rowid`).all(JSON.stringify([...threadIds])).map(row => row.id as string);
  }
  uncleanedJobs(): Omit<Job, 'command'>[] {
    return this.statement(`SELECT data FROM jobs WHERE (${uncleaned}) = 1 ORDER BY rowid`).all().map(row => JSON.parse(row.data as string));
  }
  // Jobs that are not complete or dismissed, from the state index. `IN` searches the index; `NOT IN` would scan the table.
  activeJobs(): Omit<Job, 'command'>[] { return this.statement(`SELECT data FROM jobs WHERE state IN (${LIVE_STATES}) ORDER BY rowid`).all().map(row => JSON.parse(row.data as string)); }
  // From the jobs_instance index alone. Date.parse's order, not the strings', so differently written timestamps still compare.
  instanceReservations(instanceId: string): Reservations {
    const row = this.statement(`SELECT count(*) AS count, max(round(unixepoch(${jobCreated}, 'subsec') * 1000)) AS last FROM jobs WHERE ${jobInstance} = ?`).get(instanceId)!;
    return { count: row.count as number, ...row.last !== null ? { lastCreatedAt: row.last as number } : {} };
  }
  // A removed Epic member stays if it is active or ran since the plan began.
  planTaskIds(createdAt: string) {
    const rows = this.statement(`SELECT json_extract(data,'$.taskId') AS id FROM jobs WHERE state IN (${LIVE_STATES})
      UNION ALL SELECT json_extract(data,'$.taskId') AS id FROM jobs
      WHERE json_extract(data,'$.state')='complete' AND ${jobCreated} >= ?`).all(createdAt);
    return new Set(rows.map(row => row.id as string | null));
  }
  jobByRequest(requestId: string): Omit<Job, 'command'> | undefined {
    const row = this.statement("SELECT data FROM jobs WHERE json_extract(data, '$.requestId') = ? ORDER BY rowid LIMIT 1").get(requestId);
    return row && JSON.parse(row.data as string);
  }
  // Oldest first. Status lists completed jobs by start. Timing includes dismissals and orders by finish.
  finishedJobs(limit = 30, by: 'started' | 'completed' = 'started'): Omit<Job, 'command'>[] {
    const source = by === 'completed' ? `WHERE ${terminal} ORDER BY ${jobCompleted} DESC, rowid DESC` : "WHERE state = 'complete' ORDER BY rowid DESC";
    return this.statement(`SELECT data FROM jobs ${source} LIMIT ?`).all(limit).map(row => JSON.parse(row.data as string)).toReversed();
  }
  statusRevisions(): Record<string, number> {
    const revisions: Record<string, number> = Object.fromEntries(this.statement('SELECT section, n FROM revisions').all().map(row => [row.section, row.n]));
    revisions.sessionTickets = (revisions.sessionTickets ?? 0) - (revisions.sessionMeta ?? 0);
    return revisions;
  }
  // Changes when another connection commits. A reader polls it to learn the scheduler wrote, without reading any rows.
  dataVersion(): number { return this.statement('PRAGMA data_version').get()!.data_version as number; }
  // Calls notify after another connection writes, checking at most once per interval; returns the stop function.
  watch(notify: () => void, intervalMs = 1000, needsRefresh?: () => boolean) {
    let seen = this.dataVersion(), journal = this.journalWrites;
    const timer = setInterval(() => {
      if (this.closed) return clearInterval(timer);
      const now = this.dataVersion(); if (now !== seen || journal !== this.journalWrites || needsRefresh?.()) { seen = now; journal = this.journalWrites; notify(); }
    }, intervalMs);
    return () => clearInterval(timer);
  }
  // Historical source classification needs identity and kind, never dispatch prompts.
  jobSources(exclusionsOnly = false): Pick<Job, 'kind' | 'threadId'>[] {
    const filter = exclusionsOnly ? "kind IN ('upstream','discovery') AND " : '';
    return this.statement(`SELECT kind, thread_id AS threadId FROM job_sources WHERE ${filter}
      (EXISTS (SELECT 1 FROM jobs WHERE jobs.id = job_sources.id) OR EXISTS (SELECT 1 FROM job_history WHERE job_history.id = job_sources.id))`).all() as Pick<Job, 'kind' | 'threadId'>[];
  }
  recentJobs(limit = 15): Omit<Job, 'command'>[] {
    const at = "coalesce(json_extract(data, '$.completedAt'), json_extract(data, '$.dismissedAt'), json_extract(data, '$.createdAt'))";
    return (['jobs', 'job_history'] as const).flatMap(table => this.statement(`SELECT data, ${at} AS at FROM ${table} WHERE json_extract(data, '$.state') IN ('complete', 'dismissed') AND ${at} > '' ${table === 'job_history' ? 'AND NOT EXISTS (SELECT 1 FROM jobs WHERE jobs.id = job_history.id)' : ''} ORDER BY ${at} DESC LIMIT ?`).all(limit))
      .sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, limit).map(row => JSON.parse(row.data as string));
  }
  private lock(key: string) {
    const previous = this.locks.get(key), gate = Promise.withResolvers<void>();
    this.locks.set(key, gate.promise);
    // A ticket a lane left out because it was locked can be selected again once its lock is gone, even if no job was written.
    // A release nobody observed changes nothing any decision read, so it leaves the revision alone.
    return { previous, release: () => {
      gate.resolve();
      if (this.locks.get(key) !== gate.promise) return;
      this.locks.delete(key);
      if (this.observedLocks.delete(key)) this.revision++;
    } };
  }
  tryLock(key: string) { if (!this.locks.has(key)) return this.lock(key).release; }
  async exclusive<T>(keys: string[], work: () => Promise<T>): Promise<T> {
    const releases: (() => void)[] = [];
    try {
      for (const key of [...new Set(keys)].sort()) {
        const lease = this.lock(key); releases.push(lease.release); await lease.previous;
      }
      return await work();
    } finally { for (const release of releases.reverse()) release(); }
  }
  isLocked(key: string) {
    const locked = this.locks.has(key);
    if (locked && key.startsWith('ticket:')) this.observedLocks.add(key);
    return locked;
  }
  history(taskId?: string): Omit<Job, 'command'>[] {
    const match = "json_extract(data,'$.taskId') = ?";
    return this.statement(`SELECT data FROM job_history WHERE ${taskId === undefined ? '' : match + ' AND '}id NOT IN (SELECT id FROM jobs)
      UNION ALL SELECT data FROM jobs ${taskId === undefined ? '' : 'WHERE ' + match}`).all(...taskId === undefined ? [] : [taskId, taskId])
      .map(r => JSON.parse(r.data as string)).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  // Repeat the boundary millisecond: another job can commit at the same time as the last read's newest row.
  historySince(after: number): { jobs: Omit<Job, 'command'>[]; changed: number } {
    const changed = `${jobChanged} >= ?`;
    const rows = this.statement(`SELECT data, ${jobChanged} AS changed FROM job_history WHERE ${changed} AND id NOT IN (SELECT id FROM jobs) UNION ALL SELECT data, ${jobChanged} FROM jobs WHERE ${changed}`).all(after, after);
    return { jobs: rows.map(r => JSON.parse(r.data as string)).sort((a, b) => a.createdAt.localeCompare(b.createdAt)), changed: Math.max(after, ...rows.map(r => r.changed as number)) };
  }
  archiveJob(job: Job) {
    const { command, ...row } = job, branch = assignedBranch(job);
    if (this.statement('INSERT INTO job_history VALUES(?,?) ON CONFLICT(id) DO NOTHING').run(job.id, JSON.stringify({ ...row, ...branch ? { branch } : {}, historyOnly: true })).changes && command !== undefined)
      this.statement('INSERT OR IGNORE INTO job_commands VALUES(?,?)').run(job.id, JSON.stringify(command));
  }
  jobForThread(threadId: string) {
    const row = this.statement('SELECT min(id) AS id FROM job_sources WHERE thread_id=? HAVING count(*)=1').get(threadId);
    return row ? this.job(String(row.id)) : undefined;
  }
  inputResolved(jobId: string, requestId: string) {
    return !!this.statement("SELECT 1 FROM milestones WHERE job_id=? AND kind='thread.input_resolved' AND request_id=? LIMIT 1").get(jobId, requestId);
  }
  recordInput(job: Job, requestId: string, kind: 'approval' | 'user_input', at: string, milestoneId: string) {
    const inactive = ['complete', 'dismissed'].includes(job.state);
    this.record('thread.needs_input', jobLabel(job) + (kind === 'approval' ? ' needs approval' : ' has a question'), {
      milestoneId, kind, requestId, threadId: job.threadId, ticketKey: job.ticketKey, projectId: job.projectId, inactive,
    }, job.id, at);
  }
  phaseKey(jobId: string): string | undefined { return this.statement('SELECT key FROM job_phase_keys WHERE id=?').get(jobId)?.key as string | undefined; }
  // One snapshot across both sides of journal retention. The job.created row proves
  // we still have the beginning of a run, even when it never marked a phase.
  timingEvents(jobIds: string[]) {
    return this.statement(`WITH selected AS (SELECT value FROM json_each(?)), timing AS (
      SELECT * FROM timing_journal WHERE job_id IN selected
      UNION ALL SELECT * FROM timing_history WHERE job_id IN selected
      UNION ALL SELECT id, job_id, occurred_at, kind, NULL, outcome, request_id FROM milestones
        WHERE job_id IN selected AND kind IN ('thread.run_settled','thread.needs_input')
    ) SELECT job_id AS jobId, time, kind, phase, outcome, coalesce(request_id, id) AS requestId
      FROM timing ORDER BY time, id`).all(JSON.stringify(jobIds)) as {
        jobId: string; time: string; kind: string; phase: string | null; outcome: string | null; requestId: string | number;
      }[];
  }
  lastPhase(jobId: string): string | undefined {
    const row = this.statement("SELECT json_extract(data, '$.phase') AS phase FROM events WHERE job_id=? AND kind='job.phase' ORDER BY id DESC LIMIT 1").get(jobId);
    return row?.phase as string | undefined;
  }
  turnOutcome(jobId: string, runId: string) {
    return this.statement("SELECT outcome FROM milestones WHERE job_id=? AND kind='thread.run_settled' AND run_id=? LIMIT 1").get(jobId, runId)?.outcome;
  }
  jobPrUrls(id: string): string[] {
    const row = this.statement(`SELECT json_extract(data, '$.prUrls') AS urls FROM jobs WHERE id=?
      UNION ALL SELECT json_extract(data, '$.prUrls') FROM job_history WHERE id=? LIMIT 1`).get(id, id);
    return row?.urls ? JSON.parse(row.urls as string) : [];
  }
  job(id: string, detail: 'full' | 'branch' = 'full'): Job | undefined {
    const row = this.statement('SELECT data FROM jobs WHERE id=? UNION ALL SELECT data FROM job_history WHERE id=? LIMIT 1').get(id, id);
    if (!row) return undefined;
    const job: Job = JSON.parse(row.data as string);
    if (detail === 'branch' && job.branch) return job;
    const command = this.statement('SELECT data FROM job_commands WHERE id=?').get(id);
    return command ? { ...job, command: JSON.parse(command.data as string) } : job;
  }
  // Every job write passes through here, so the journal records each state change and delivered PR once.
  save(job: Job) {
    if (job.historyOnly || this.statement('SELECT id FROM job_history WHERE id=?').get(job.id)) throw new Error('Historical runs are read-only');
    const saved = this.statement('SELECT data FROM jobs WHERE id=?').get(job.id), before: Job | undefined = saved && JSON.parse(saved.data as string);
    // A job from a list read has no command; saving it leaves the stored one alone. The command is written before the job, so a saved job never lacks it.
    const { command, phaseKey, ...fields } = job, branch = assignedBranch(job), row = branch ? { ...fields, branch } : fields;
    if (phaseKey) this.statement('INSERT OR IGNORE INTO job_phase_keys VALUES(?,?)').run(job.id, phaseKey);
    if (command !== undefined) this.statement('INSERT INTO job_commands VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE job_commands.data != excluded.data').run(job.id, JSON.stringify(command));
    if (this.statement('INSERT INTO jobs VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET task_id=excluded.task_id, data=excluded.data WHERE jobs.data != excluded.data OR jobs.task_id IS NOT excluded.task_id').run(job.id, ['complete', 'dismissed'].includes(job.state) ? null : job.taskId, JSON.stringify(row)).changes && (!before || jobInputs(before) !== jobInputs(row))) this.revision++;
    const label = jobLabel(job), detail = { ticketKey: job.ticketKey, projectId: job.projectId, kind: job.kind, state: job.state, model: job.modelSelection?.model, provider: job.providerDriver };
    if (!before) this.record('job.created', `${label} started on ${job.modelSelection?.model ?? 'the assigned model'}`, { ...detail, reason: job.modelReason }, job.id);
    else if (before.state !== job.state || (before.authWait && !job.authWait && job.state === 'waiting')) {
      // A human question replacing a sign-in wait needs its own notification even though both are waiting.
      this.record('job.state', `${label} ${STATE_TEXT[job.state]}`, {
        ...detail, reason: job.reason,
        ...(job.authWait && job.state === 'waiting' ? { authHold: job.authWait.holdId } : {}),
        ...(job.reportMissing ? { reportMissing: true } : {}),
        ...(job.reason === 'T3 is awaiting human input' && job.thread?.pendingId && job.thread.pendingAt ? { requestId: job.thread.pendingId } : {}),
      }, job.id);
    }
    if (job.state === 'waiting' && job.reason === 'T3 is awaiting human input' && job.thread?.pendingId && job.thread.pendingAt &&
        (before?.thread?.pendingId !== job.thread.pendingId || before.state !== 'waiting')) {
      const { pending, pendingId, pendingAt } = job.thread;
      this.recordInput(job, pendingId, ['permission', 'command', 'file-read', 'file-change'].includes(pending ?? '') ? 'approval' : 'user_input',
        pendingAt, 'thread.needs_input:' + pendingId);
    }
    for (const url of job.prUrls ?? []) if (!before?.prUrls?.includes(url)) this.record('job.pr', `${label} opened ${url.replace(/^https:\/\/github\.com\//, '')}`, { ...detail, url }, job.id);
    const lifecycle = (j: Job) => JSON.stringify([j.state, j.thread?.worktreePath, j.thread?.branch, j.thread?.status, j.resumedAt, j.workspaceCleanup?.path, j.dismissedWorktreePath, j.workspaceCleanedAt]);
    if (!before || lifecycle(before) !== lifecycle(job)) this.onCleanupChange?.();
  }
  cleanupActions(): CleanupAction[] { return this.statement('SELECT data FROM cleanup_actions ORDER BY rowid DESC').all().map(r => JSON.parse(r.data as string)); }
  cleanupAction(id: string): CleanupAction | undefined { const row = this.statement('SELECT data FROM cleanup_actions WHERE id=?').get(id); return row ? JSON.parse(row.data as string) : undefined; }
  saveCleanupAction(action: CleanupAction) {
    const before = this.cleanupAction(action.id);
    this.statement('INSERT INTO cleanup_actions VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(action.id, JSON.stringify(action));
    if (!before || action.outcomes.some(outcome => outcome.state === 'confirmed' && outcome.physicalRemoval === true && !before.outcomes.some(old => old.path === outcome.path && old.physicalRemoval === true))) this.onCleanupChange?.();
  }
  // Plans in the order the scheduler serves them: the owner's saved order first, then the rest as created.
  plans(filter?: 'active' | string): Plan[] {
    const rows = filter === undefined ? this.statement('SELECT data FROM plans ORDER BY rowid').all()
      : filter === 'active' ? this.statement(`SELECT data FROM plans WHERE ${planState} = 'active' ORDER BY rowid`).all()
      : this.statement(`SELECT data FROM plans WHERE ${planState} = 'active' OR (${planState} IN ('done', 'cancelled') AND ${planFinished} > julianday(?)) ORDER BY rowid`).all(filter);
    return this.orderedPlans(rows);
  }
  planByRequest(requestId: string, savedId?: string): Plan | undefined {
    const rows = this.statement("SELECT data FROM plans WHERE json_extract(data,'$.requestId')=? OR id=? ORDER BY rowid").all(requestId, savedId ?? null);
    return this.orderedPlans(rows)[0];
  }
  private orderedPlans(rows: { data?: unknown }[]) {
    const plans = rows.map(r => JSON.parse(r.data as string) as Plan);
    return this.inPlanOrder(plans);
  }
  private inPlanOrder<T extends { id: string }>(plans: T[]) {
    if (plans.length < 2) return plans;
    const rank = new Map((JSON.parse(this.get('planOrder') || '[]') as string[]).map((id, i) => [id, i]));
    return rank.size ? plans.map((plan, i) => ({ plan, at: rank.get(plan.id) ?? rank.size + i })).sort((a, b) => a.at - b.at).map(row => row.plan) : plans;
  }
  // Legacy runs borrow session titles first, then plan tickets and targets in the scheduler's order.
  runTitles() {
    const titles = new Map<string, string>();
    for (const row of this.statement("SELECT task_id, json_extract(data,'$.title') AS title FROM session_tickets").iterate()) {
      titles.set(row.task_id as string, row.title as string);
    }
    const plans = this.statement(`SELECT id,
      json_extract(data,'$.target.id') AS target, json_extract(data,'$.target.title') AS title,
      (SELECT json_group_array(json_array(json_extract(value,'$.id'),json_extract(value,'$.title')))
       FROM json_each(plans.data,'$.tickets')) AS tickets FROM plans ORDER BY rowid`).all();
    for (const row of this.inPlanOrder(plans as { id: string; target: string | null; title: string; tickets: string }[])) {
      for (const [id, title] of JSON.parse(row.tickets) as [string, string][]) titles.set(id, title);
      if (row.target) titles.set(row.target, row.title);
    }
    return titles;
  }
  plan(id: string): Plan | undefined { const row = this.statement('SELECT data FROM plans WHERE id=?').get(id); return row ? JSON.parse(row.data as string) : undefined; }
  savePlan(plan: Plan) {
    const before = this.plan(plan.id);
    if (before && before.state !== 'active' && plan.state === 'active') return;
    if (this.statement('INSERT INTO plans VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE plans.data != excluded.data').run(plan.id, JSON.stringify(plan)).changes && (!before || planInputs(before) !== planInputs(plan))) this.revision++;
    const detail = { planId: plan.id, ticketKey: plan.target?.key, epicId: plan.epic?.id, tickets: plan.tickets.map(t => t.key) };
    const name = plan.queued ? `Run ${plan.target!.key}` : plan.epic ? `Epic ${plan.epic.title}` : `Chain to ${plan.target!.key}`, count = `${plan.tickets.length} ticket${plan.tickets.length === 1 ? '' : 's'}`;
    if (!before) this.record('plan.created', plan.queued ? `${name} queued` : `${name} started with ${count}${plan.epic ? '' : ' ahead of it'}`, detail);
    else {
      const newlyDismissed = (plan.dismissed ?? []).filter(id => !(before.dismissed ?? []).includes(id));
      if (newlyDismissed.length) {
        const keys = newlyDismissed.map(id => planTickets(plan).find(t => t.id === id)?.key ?? id);
        this.record('plan.ticket.dismissed', `Dismissed ${keys.join(', ')} from ${name}`, { ...detail, taskIds: newlyDismissed, keys });
      }
      if (before.state !== plan.state) this.record('plan.state', `${name} ${plan.state === 'done' ? plan.queued && !plan.target?.done && !plan.dismissed?.includes(plan.target!.id) ? 'dispatched' : 'finished' : 'cancelled'}`, { ...detail, state: plan.state });
    }
  }
  private collection?: { seq: number; threads: Map<string, SessionThread>; tickets: Map<string, SessionTicket> };
  // The caller edits private copies of changed records. Each batch takes a stable view of the two maps.
  sessionBatch() {
    const latest = Number(this.statement('SELECT coalesce(max(seq),0) AS seq FROM session_changes').get()!.seq);
    if (!this.collection) {
      this.collection = {
        seq: latest,
        threads: new Map(this.sessionThreads().map(row => [row.id, row])),
        tickets: new Map(this.sessionTickets().filter(row => !row.consumed).map(row => [row.taskId, row])),
      };
    } else if (latest !== this.collection.seq) {
      const { threads, tickets, seq } = this.collection;
      const changes = this.statement(`SELECT c.source, c.identity, coalesce(t.data, s.data) AS data
        FROM session_changes c
        LEFT JOIN session_threads t ON c.source='session_threads' AND t.id=c.identity
        LEFT JOIN session_tickets s ON c.source='session_tickets' AND s.task_id=c.identity
        WHERE c.seq>? AND c.seq<=? ORDER BY coalesce(t.rowid,s.rowid)`).all(seq, latest);
      for (const change of changes) {
        const id = String(change.identity), row = change.data && JSON.parse(change.data as string);
        if (change.source === 'session_threads') {
          if (row) threads.set(id, row); else threads.delete(id);
        } else if (row && !row.consumed) tickets.set(id, row);
        else tickets.delete(id);
      }
      this.collection.seq = latest;
    }
    return { threads: new Map(this.collection.threads), tickets: new Map(this.collection.tickets) };
  }
  // The triage results revision already tracks every change to a ticket's launched identity.
  private launches?: { revision: number; jobs: Pick<Job, 'id' | 'taskId' | 'state' | 'reason'>[] };
  ticketLaunches() {
    const revision = this.statusRevisions().triageResults ?? 0;
    if (this.launches?.revision !== revision) {
      const jobs = this.statement(`SELECT id, json_extract(data,'$.taskId') AS taskId, state, json_extract(data,'$.reason') AS reason
        FROM jobs WHERE (${statusJobs.tickets}) = 1 ORDER BY rowid`).all() as Pick<Job, 'id' | 'taskId' | 'state' | 'reason'>[];
      this.launches = { revision, jobs };
    }
    return this.launches.jobs;
  }
  sessionThreads(exclusionsOnly = false): SessionThread[] {
    const filter = exclusionsOnly ? `WHERE (${excludedSession}) = 1` : '';
    return this.statement(`SELECT data FROM session_threads ${filter} ORDER BY rowid`).all().map(r => JSON.parse(r.data as string));
  }
  sessionThread(id: string): SessionThread | undefined { const row = this.statement('SELECT data FROM session_threads WHERE id=?').get(id); return row ? JSON.parse(row.data as string) : undefined; }
  saveSessionThread(thread: SessionThread) { this.statement('INSERT INTO session_threads VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE data != excluded.data').run(thread.id, JSON.stringify(thread)); }
  sessionTickets(visible = false): SessionTicket[] { return this.statement(visible
    ? `SELECT data FROM session_tickets WHERE (${listedSessionTicket}) = 1 ORDER BY rowid`
    : 'SELECT data FROM session_tickets ORDER BY rowid').all().map(r => JSON.parse(r.data as string)); }
  // Missing and archived tickets can return. Dismissal and consumption are permanent.
  invalidateSessionTickets(change?: { projectId: string; ticketId: string | null }) {
    const scope = change?.ticketId ? ' AND task_id=?' : change ? ` AND ${sessionProject}=?` : '';
    const due = new Date(0).toISOString();
    this.statement(`UPDATE session_tickets SET data=json_set(data,'$.refreshAfter',?)
      WHERE ${refreshableSession} AND json_extract(data,'$.refreshAfter') IS NOT ?${scope}`)
      .run(due, due, ...change ? [change.ticketId || change.projectId] : []);
  }
  sessionTicket(taskId: string): SessionTicket | undefined { const row = this.statement('SELECT data FROM session_tickets WHERE task_id=?').get(taskId); return row ? JSON.parse(row.data as string) : undefined; }
  // Returns the row as stored: a dismissal or consumption already recorded is kept.
  saveSessionTicket(ticket: SessionTicket): SessionTicket {
    const current = this.sessionTicket(ticket.taskId);
    ticket = { ...ticket, ...current?.dismissedAt && !Object.hasOwn(ticket, 'dismissedAt') ? { dismissedAt: current.dismissedAt } : {}, ...current?.consumed && !Object.hasOwn(ticket, 'consumed') ? { consumed: current.consumed } : {} };
    this.statement('INSERT INTO session_tickets VALUES(?,?) ON CONFLICT(task_id) DO UPDATE SET data=excluded.data WHERE data != excluded.data').run(ticket.taskId, JSON.stringify(ticket));
    return ticket;
  }
  record(kind: string, text: string, data: Record<string, unknown> = {}, jobId: string | null = null, time = new Date().toISOString()) {
    const milestone = typeof data.milestoneId === 'string' && jobId !== null;
    if (milestone) this.db.exec('BEGIN IMMEDIATE');
    let lastInsertRowid;
    try {
      if (milestone) {
        const receipt = this.statement('INSERT OR IGNORE INTO milestones VALUES(?,?,?,?,?,?,?)').run(jobId, String(data.milestoneId), kind, new Date(time).toISOString(),
          typeof data.requestId === 'string' ? data.requestId : null, typeof data.runId === 'string' ? data.runId : null, typeof data.outcome === 'string' ? data.outcome : null);
        if (!receipt.changes) { this.db.exec('COMMIT'); return; }
        if (kind === 'thread.needs_input') data.inactive ||= this.inputResolved(jobId, String(data.requestId));
      }
      ({ lastInsertRowid } = this.statement('INSERT INTO events(time, kind, job_id, text, data) VALUES(?,?,?,?,?)').run(time, kind, jobId, text, JSON.stringify(data)));
      if (milestone) this.db.exec('COMMIT');
    } catch (error) {
      if (milestone) this.db.exec('ROLLBACK');
      throw error;
    }
    this.journalWrites++; // SQLite data_version excludes this connection’s own commits.
    try { this.onEvent?.({ id: Number(lastInsertRowid), time, kind, jobId, text, data }); } catch { /* The journal write stands; a listener reports its own failures. */ }
  }
  events(limit = 100, jobId?: string, kind?: string): FactoryEvent[] {
    const rows = jobId
      ? this.statement('SELECT * FROM events WHERE job_id=? ORDER BY id DESC LIMIT ?').all(jobId, limit)
      : kind ? this.statement('SELECT * FROM events WHERE kind=? ORDER BY id DESC LIMIT ?').all(kind, limit)
      // Start at the minimum signed rowid so migrated events with negative IDs stay visible.
      : this.statement('SELECT * FROM events WHERE id >= -9223372036854775808 ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map(r => ({ id: r.id as number, time: r.time as string, kind: r.kind as string, jobId: r.job_id as string | null, text: r.text as string, data: JSON.parse(r.data as string) }));
  }
  // Capture order before any reads, and share this recorder with nested dispatches and the error path.
  decisionRecorder(origin: DecisionOrigin = { workKind: 'tickets' }) {
    const sequence = Number(this.get('decisionSequence') ?? 0) + 1;
    this.set('decisionSequence', String(sequence));
    const check = { ...origin, sequence, startedAt: new Date().toISOString() };
    return (result: Decision): Decision => { this.decide({ ...result, origin: check }); return result; };
  }
  currentDecision(): Decision | null {
    const decisions = decisionKeys.map(key => JSON.parse(this.get(key) ?? 'null') as CheckDecision | null);
    const selected = decisions.filter((check): check is CheckDecision => !!check);
    const result = selected.filter(check => check.reason === 'error').sort(newestDecision)[0] ?? decisions[0] ?? selected.sort(newestDecision)[0];
    if (!result) return null;
    const { checks, ...decision } = result;
    return decision;
  }
  // Store a decision and journal it only when the outcome changes, so a quiet factory does not flood the log.
  decide(result: CheckDecision) {
    const key = result.origin?.workKind === 'upstream' ? 'upstreamDecision' : result.origin?.workKind === 'chains' ? 'chainDecision' : 'lastDecision';
    let before: CheckDecision | null = JSON.parse(this.get(key) ?? 'null');
    if (result.origin) {
      // Old runtimes misplaced background preflight errors globally. A fresh successful preflight
      // proves that shared read recovered; arbitrary legacy errors retain their warning.
      if (result.reason !== 'error') {
        const global: CheckDecision | null = JSON.parse(this.get('lastDecision') ?? 'null');
        if (global && !global.origin && !global.checks && global.reason === 'error' && /^t3\.(shell|providers) failed\b/.test(String(global.message)) && result.origin.startedAt >= global.at) this.set('lastDecision', 'null');
      }
      const current: CheckDecision | null = JSON.parse(this.get(key) ?? 'null');
      const checks = { ...current?.checks ?? (current && key === 'lastDecision' && current.reason !== 'error' ? { legacy: current } : {}) };
      const lane = result.origin.manual ? 'manual' : result.origin.providerDriver ?? 'all';
      before = checks[lane] ?? null;
      if ((checks[lane]?.origin?.sequence ?? 0) <= result.origin.sequence) {
        checks[lane] = result;
        const selected = selectDecision(Object.values(checks))!;
        this.set(key, JSON.stringify({ ...selected, checks }));
      }
    } else this.set(key, JSON.stringify(result));
    this.trackQuotaHolds(result);
    const text = decisionText(result);
    // Dispatches have job events; routine paused checks are status, not activity.
    if (text && !['dispatched', 'disabled'].includes(result.reason) && (result.reason === 'error' || !before || decisionText(before) !== text)) this.record('decision', text, { reason: result.reason, origin: result.origin, streams: (result.streams as unknown[] | undefined)?.map((s: any) => ({ provider: s.provider, reason: s.reason })), message: result.message });
  }
  // Journal a quota hold once per provider: when automatic admission first holds eligible work for quota, and again only
  // after that provider admits, holds for another reason or has nothing waiting. A lane decides only its own provider;
  // manual starts and unreadable quotas (free-text reasons) leave a hold as it is.
  private trackQuotaHolds(result: CheckDecision) {
    if (result.origin?.manual) return;
    for (const stream of (result.streams ?? []) as { driver?: string; provider?: string; reason?: string }[]) {
      if (!stream.driver || !stream.reason || (result.origin?.providerDriver && stream.driver !== result.origin.providerDriver)) continue;
      const key = `quotaHold:${stream.driver}`, held = this.get(key);
      // Quota is checked before the queue, so an empty queue still reports the quota reason.
      const quotaHold = QUOTA_HOLDS.some(reason => reason === stream.reason);
      if (quotaHold && result.eligible === 0) { if (held) this.set(key, ''); }
      else if (quotaHold) {
        if (held || !(Number(result.eligible) > 0)) continue;
        const holdId = `${stream.driver}:${result.at}`;
        this.set(key, holdId);
        this.record('quota.hold', `${stream.provider ?? stream.driver} work held for quota`, { driver: stream.driver, hold: stream.reason, reason: streamReason(stream.reason), holdId, state: 'held' });
      } else if (held && /^[a-z]+(-[a-z]+)*$/.test(stream.reason)) this.set(key, '');
    }
  }
  // SQLite can check a stored text value's byte length without loading its overflow pages.
  hasValue(key: string) { return !!this.statement('SELECT 1 FROM metadata WHERE key=? AND octet_length(value)>0').get(key); }
  get(key: string): string | null { return this.statement('SELECT value FROM metadata WHERE key=?').get(key)?.value as string ?? null; }
  // Publish a projection and its metadata together so other connections cannot see a partial update.
  setMany(values: Record<string, string>) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const [key, value] of Object.entries(values)) this.set(key, value);
      this.db.exec('COMMIT');
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }
  set(key: string, value: string) { if (this.statement('INSERT INTO metadata VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE metadata.value != excluded.value').run(key, value).changes && ADMISSION_KEYS.test(key)) this.revision++; }
  delete(key: string) { if (this.statement('DELETE FROM metadata WHERE key=?').run(key).changes && ADMISSION_KEYS.test(key)) this.revision++; }
  values(prefix: string): string[] { return this.statement(`SELECT value FROM metadata WHERE ${metadataRange}`).all(prefix).map(row => row.value as string); }
  // Compare whole keys, so the suffix may contain any characters, including SQL wildcards.
  deleteUnlisted(prefix: string, keep: string[]) {
    this.statement(`DELETE FROM metadata WHERE ${metadataRange} AND key NOT IN (SELECT ?1 || value FROM json_each(?2))`).run(prefix, JSON.stringify(keep));
  }
  pruneCleanup(now: string, paths?: string[]) {
    this.statement(`DELETE FROM metadata WHERE key GLOB 'cleanupReview:*' AND json_valid(value) AND json_extract(value, '$.expiresAt') <= ?`).run(now);
    if (paths) for (const prefix of ['cleanupSize:', 'cleanupReclaimChecked:']) this.deleteUnlisted(prefix, paths);
  }
  claim(): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const owner = Number(this.get('ownerPid'));
      // Offline web requests share a PID, but only the connection holding the claim may reuse or release it.
      if (owner && (owner !== process.pid || !this.claimed)) {
        try { process.kill(owner, 0); this.db.exec('ROLLBACK'); return false; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      this.set('ownerPid', String(process.pid)); this.db.exec('COMMIT'); this.claimed = true; return true;
    } catch (error) { if (this.db.isTransaction) this.db.exec('ROLLBACK'); throw error; }
  }
  close() {
    if (this.closed) return;
    this.onClose?.();
    if (this.claimed && Number(this.get('ownerPid')) === process.pid) this.delete('ownerPid');
    this.db.close();
    this.closed = true;
  }
}
