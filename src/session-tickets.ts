// Session tickets: tickets that T3 sessions report creating, collected into one durable list the operator can
// start or dismiss from. Collection reads every top-level session's conversation through the public T3 history
// contract, confirms each reported ticket against the tracker, and keeps its progress in the Store so a restart
// resumes where it stopped. It never changes a ticket, starts work, or alters automatic scheduling.
import { z } from 'zod';
import { backgroundCheckpoint, backgroundRead } from './read-context.ts';
import { T3, type Session } from './clients.ts';
import { TicketNotFound, ticketSchema, type Ticket, type Tracker } from './tracker.ts';
import { Store, type Job, type SessionRef, type SessionSource, type SessionThread, type SessionTicket } from './store.ts';
import { ticketDifficulty } from './policy.ts';
import { log, safeError } from './scheduler.ts';
import type { Config, Project } from './config.ts';
import { importedTickets, importedTicketSource } from './imported-tickets.ts';

const PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'];
const CATALOG_MS = 10 * 60_000; // tracker projects and columns rarely change
const REFRESH_MS = 5 * 60_000; // a listed ticket's status, priority, title and labels are re-read at most this often
const CLOCK_SKEW_MS = 5 * 60_000; // T3 and the tracker keep separate clocks
const RETRY_MS = 5 * 60_000; // failed tracker lookups wait this long per attempt, up to an hour
const OUTAGE_GRACE_MS = 15 * 60_000; // a shorter outage clears on its own and is logged, not shown
export const REPORT_VERSION = 6;
const MAX_REPORT_KEYS = 200;

interface CatalogProject { id: string; workspaceId?: string; name: string; slug: string; ready: string[]; final: string[] }
interface Catalog { at: number; projects: Record<string, CatalogProject> }
export interface Budget { reads?: number; lookups?: number; refreshes?: number }

// Apply the same priority to page reads and confirmations, including unfinished history walks.
const recentFirst = (a: Pick<SessionThread, 'updatedAt' | 'createdAt' | 'backfill'>, b: typeof a) =>
  (b.backfill?.updatedAt ?? b.updatedAt ?? b.createdAt).localeCompare(a.backfill?.updatedAt ?? a.updatedAt ?? a.createdAt);

// Creation reports: a block of an assistant message with a clause that says it created, filed or opened something,
// naming tracker keys or task links. Tables need an affirmative creation introduction. Quoted lines and code
// are not reports. A negator counts only against the creation verb in its own clause, so "did not find one,
// so I created X" reports X and "did not create X" does not.
const CREATED = /\b(?:creat(?:ed|ing)|filed|filing|opened|opening)\b/i;
const NEGATED = /\b(?:not|no|never|without|didn't|did not|wasn't|was not|cannot|can't|could not|couldn't)\b[^.\n]{0,40}\b(?:creat|fil|open)/i;
const FUTURE = /\b(?:will|planning to|going to|intend to|please)\b[^.\n]{0,40}\b(?:creat|fil|open)/i;
const CLAUSE = /[,;:]|\s(?:so|but|and|then|yet)\s/i;
const SENTENCE = /(?<=[.!?])\s+|\n+/;
const KEY = /\b([A-Z][A-Z0-9]*-\d+)\b/g;
const LINK = /\/projects\/([^/\s)]+)\/tickets\/([\w-]+)/g;
const LEGACY_LINK = /\/dashboard\/workspace\/[^/\s)]+\/project\/[^/\s)]+\/task\/([\w-]+)/g;
const reportBoundary = (line: string) => /^(?:existing|related|next|examples?|references|unfiled|not (?:created|filed|opened)|see also)\b/i.test(line.replace(/^\s*(?:(?:#{1,6}|[-*+•]|\d+[.)])\s+)?(?:\*\*|__)?/, ''));
// Explicit skill commands and the legacy release-review launch request, not titles or discussion of the skill.
const UPSTREAM_REVIEW_REQUEST = /^(?:[$/](?:skills[:/])?upstream-release-review\b|Review [^\n]+?\bfrom\b[^\n]+?\bto\b[^\n]+?\bwith\b[^\n]*\bupstream-release-review`?\s+skill(?=[.!?](?:\s|$)|\s*$))/i;
// Walk a block clause by clause. A clause with a creation verb sets the polarity (affirmed, or negated when a
// negator precedes the verb); a clause without one keeps the polarity before it. A new sentence starts neutral
// unless it continues a header ("Created two tickets:") or is a list item. Only clauses under an affirmed creation
// yield references.
function* affirmedClauses(block: string) {
  let polarity: 'yes' | 'no' | null = null, header = false;
  for (const sentence of block.split(SENTENCE)) {
    const marker = /^\s*(?:[-*+•]|\d+[.)])(?:\s|$)/.test(sentence);
    if (!header && !marker) polarity = null;
    // A header, or a bare list number the sentence split left on its own, carries its polarity into the next fragment.
    header = /:\s*$/.test(sentence) || /^\s*(?:[-*+•]|\d+[.)])\s*$/.test(sentence);
    for (const clause of sentence.split(CLAUSE)) {
      if (CREATED.test(clause) && !NEGATED.test(clause) && !FUTURE.test(clause)) polarity = 'yes';
      else if (NEGATED.test(clause) || CREATED.test(clause)) polarity = 'no';
      if (polarity === 'yes') yield clause;
    }
  }
}
// Expand only explicit ranges and line-ending numeric lists; never turn a large range into unbounded work.
function expandReportKeys(text: string) {
  return text.replace(/\b([A-Z][A-Z0-9]*)-(\d+)\s*(?:through|to|[–—])\s*(?:\1-)?(\d+)\b/g, (_, prefix, start, end) => {
    const first = Number(start), last = Number(end);
    return Number.isSafeInteger(last) && first > 0 && last >= first && last - first < MAX_REPORT_KEYS
      ? Array.from({ length: last - first + 1 }, (_, i) => `${prefix}-${first + i}`).join(', ') : '';
  }).replace(/\b([A-Z][A-Z0-9]*)-(\d+)((?:,\s*\d+)+)(?=\.?\s*$)/gm, (_, prefix, first, rest) => {
    const numbers = [first, ...rest.match(/\d+/g)].map(Number);
    return numbers.length <= MAX_REPORT_KEYS && numbers.every(n => Number.isSafeInteger(n) && n > 0) ? numbers.map(n => `${prefix}-${n}`).join(', ') : '';
  });
}

export function creationReports(text: string): Pick<SessionRef, 'kind' | 'value'>[] {
  const refs = new Map<string, Pick<SessionRef, 'kind' | 'value'>>();
  let section = false;
  const blocks = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
    .replace(/^(#{1,6}\s+[^\n]+|\*\*[^\n]+\*\*|__[^\n]+__)\s*$/gm, '\n\n$1\n\n').split(/\n\s*\n/);
  for (const block of blocks) {
    const lines = block.split('\n').filter(line => !/^\s*>/.test(line));
    const plain = expandReportKeys(lines.filter(line => !/^\s*\|/.test(line)).join('\n')).trim();
    const table = lines.filter(line => /^\s*\|/.test(line)).map(line => line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(cell => cell.trim()));
    const ticketColumn = table[0]?.findIndex(cell => /^(?:tickets?|issues?|keys?)$/i.test(cell.replace(/\*|_/g, ''))) ?? -1;
    const creationTable = ticketColumn >= 0 && table.length >= 3 && table[1]!.length === table[0]!.length && table[1]!.every(cell => /^:?-{3,}:?$/.test(cell));
    const heading = /^(?:#{1,6}\s+[^\n]+|(?:\*\*|__)[^\n]+(?:\*\*|__))$/.test(plain);
    const list = /^\s*(?:[-*+•]|\d+[.)])\s/.test(plain);
    const stop = reportBoundary(plain);
    const clauses = [...affirmedClauses(plain)];
    // A compound verb ("Created and verified six tickets") splits the verb and its noun into separate affirmed clauses.
    const summary = plain.split(SENTENCE).some(sentence => {
      const affirmed = [...affirmedClauses(sentence)].join(' ');
      return /\b(?:created|filed|opened)\b/i.test(affirmed) && /\b(?:tickets?|issues?|these|following)\b/i.test(affirmed);
    });
    const inherited = section && list && !stop;
    section = !stop && (summary || (section && (heading || list || (!plain && creationTable))));
    const listBody = plain.split('\n').filter(line => !reportBoundary(line)).join('\n');
    const reported = inherited
      ? listBody.split(/(?=^\s*(?:[-*+•]|\d+[.)])\s)/m).flatMap(item => [...affirmedClauses(`Created tickets:\n${item}`)])
      : clauses;
    // Only the table's ticket column is creation evidence; descriptions can mention existing tickets.
    if (section && creationTable) for (const row of table.slice(2)) {
      const cell = row[ticketColumn]!;
      if (row.length === table[0]!.length && !reportBoundary(cell)) reported.push(...affirmedClauses(`Created tickets:\n- ${expandReportKeys(cell)}`));
    }
    // Batch summaries often state their exact number range in the next sentence of the same paragraph.
    if (summary) for (const range of plain.matchAll(/\bNumbers\s+(?:run|range(?: from)?)\s+([^.!?\n]+)/gi)) reported.push(range[1]!);
    const body = reported.join('\n');
    for (const [, , taskId] of body.matchAll(LINK)) refs.set(`task:${taskId}`, { kind: 'task', value: taskId });
    for (const [, taskId] of body.matchAll(LEGACY_LINK)) refs.set(`legacy-task:${taskId}`, { kind: 'legacy-task', value: taskId });
    // A legacy link's label is in the old key namespace; its stable source ID is the reference.
    const keyBody = body.replace(/\[[^\]\n]*\]\(([^)]*)\)/g, (link: string, url: string) => url.match(LEGACY_LINK) ? ' ' : link);
    for (const [, key] of keyBody.replace(LINK, ' ').replace(LEGACY_LINK, ' ').matchAll(KEY)) refs.set(`key:${key}`, { kind: 'key', value: key });
  }
  return [...refs.values()];
}

// Tool calls are the authoritative creation evidence: a completed Kanvil create or duplicate call, whatever the
// session later says about it. T3 omits tool output from history, so confirmation reads the full item.
const KANVIL_CREATION = /(?:^|\.|__)(?:create|duplicate)_ticket$/;
// A call still running when its page is scanned is never revisited by ordinal, so it waits in pending instead.
const UNFINISHED = new Set(['idle', 'pending', 'running', 'waiting']);
class ToolCallUnfinished extends Error {}
const toolCall = z.object({ status: z.string().nullish(), toolName: z.string().nullish(), toolSource: z.object({ key: z.string() }).passthrough().nullish() }).passthrough();
const kanvilCreation = (item: unknown) => {
  const call = toolCall.safeParse(item);
  return call.success && (call.data.status === 'completed' || UNFINISHED.has(call.data.status ?? '')) && call.data.toolSource?.key === 'mcp:kanvil' && KANVIL_CREATION.test(call.data.toolName ?? '');
};
async function toolTicketId(t3: T3, threadId: string, itemId: string) {
  const item = await t3.turnItem(threadId, itemId), status = toolCall.safeParse(item).data?.status ?? '';
  if (UNFINISHED.has(status)) throw new ToolCallUnfinished('Kanvil tool call has not finished');
  return status === 'completed' ? createdTicketId(item) : null;
}
// Codex returns the result object; Claude returns it as JSON text in `content`.
export function createdTicketId(item: unknown): string | null {
  let output = z.object({ output: z.unknown() }).passthrough().safeParse(item).data?.output;
  const text = z.object({ content: z.string() }).passthrough().safeParse(output);
  if (text.success) { try { output = JSON.parse(text.data.content); } catch { return null; } }
  return z.object({ result: z.object({ id: z.string() }).passthrough() }).passthrough().safeParse(output).data?.result.id ?? null;
}

// A Factory start counts once T3 has the thread; a dispatch that was only prepared, or whose outcome is unknown, does not.
export const launched = (job: Pick<Job, 'state' | 'reason'>) => job.state !== 'dispatching' || job.reason === 'T3 accepted dispatch';
// A ticket the start lists no longer offer: a run launched for it, or it waits as the target of a queued run or a chain.
// A queued run or chain that is cancelled lists the ticket again.
export function startedTickets(store: Pick<Store, 'jobSummaries' | 'plans'>) {
  const jobs = store.jobSummaries('tickets'), targets = new Set(store.plans('active').flatMap(plan => plan.state === 'active' && plan.target ? [plan.target.id] : []));
  return (taskId: string) => targets.has(taskId) || jobs.some(j => j.taskId === taskId && launched(j));
}

// Job ownership and stored origin/title evidence cover current and legacy Factory sessions.
function sessionSourceFilter(jobs: Pick<Job, 'kind' | 'threadId'>[], sessions: SessionThread[]) {
  const discovery = (title: string) => /^Factory discovery:/i.test(title);
  const excluded = new Set([...jobs.filter(job => job.kind === 'upstream' || job.kind === 'discovery').map(job => job.threadId), ...sessions.filter(session => session.upstreamReview || discovery(session.title)).map(session => session.id)]);
  return (threadId: string, title = '') => !excluded.has(threadId) && !discovery(title);
}

// Projects and their columns, cached in the Store; configured projects keep their configured statuses.
async function catalog(c: Config, store: Store, tracker: Tracker, reread = false): Promise<Catalog> {
  const cached = JSON.parse(store.get('sessionCatalog') ?? 'null') as Catalog | null;
  if (cached && !reread && Date.now() - cached.at < CATALOG_MS) return cached;
  const projects = await backgroundRead(() => tracker.projects());
  const column = z.object({ slug: z.string(), isFinal: z.boolean(), position: z.number() }).passthrough();
  const entries: CatalogProject[] = [];
  for (const p of projects) {
    await backgroundCheckpoint();
    const configured = c.projects.find(x => x.trackerProjectId === p.id);
    if (configured) { entries.push({ id: p.id, workspaceId: configured.trackerWorkspaceId ?? c.tracker.workspaceId, name: configured.name, slug: configured.key, ready: configured.readyStatuses, final: configured.doneStatuses }); continue; }
    const columns = z.array(column).parse(await backgroundRead(() => tracker.columns(p.id))).toSorted((a, b) => a.position - b.position);
    entries.push({ id: p.id, workspaceId: p.workspaceId, name: p.name, slug: p.slug, ready: ['todo'], final: columns.filter(x => x.isFinal).map(x => x.slug) });
  }
  const fresh: Catalog = { at: Date.now(), projects: Object.fromEntries(entries.map(e => [e.id, e])) };
  store.set('sessionCatalog', JSON.stringify(fresh));
  return fresh;
}

// Confirmation and refresh share the catalog's project/workspace ownership check.
function ticketProject(c: Config, cat: Catalog, task: Pick<z.infer<typeof trackerTask>, 'projectId' | 'workspaceId'>) {
  const project = cat.projects[task.projectId];
  return project && (task.workspaceId === undefined || task.workspaceId === (project.workspaceId ?? c.tracker.workspaceId)) ? project : undefined;
}

// Read one page of a session and record what it reports. Progress is written only with its candidates.
async function scanSession(t3: T3, save: (rec: SessionThread) => void, rec: SessionThread, session: Session) {
  const page = await backgroundRead(() => t3.conversation(session.id, rec.backfill?.cursor));
  if (page.items.some(item => item.type === 'user_message' && item.text && UPSTREAM_REVIEW_REQUEST.test(item.text.trim()))) {
    rec.upstreamReview = true; rec.updatedAt = session.updatedAt; delete rec.backfill;
    save(rec);
    return;
  }
  if (rec.upstreamReview === undefined && page.more && !page.cursor) throw new Error('T3 session history has no cursor for origin classification');
  if (!page.more) rec.upstreamReview = false;
  const unseen = page.items.filter(i => rec.lastOrdinal === undefined || i.ordinal > rec.lastOrdinal);
  for (const item of unseen) {
    const refs: Pick<SessionRef, 'kind' | 'value'>[] = item.type === 'dynamic_tool' ? (kanvilCreation(item) ? [{ kind: 'tool', value: item.id }] : [])
      : item.type === 'assistant_message' && item.text ? creationReports(item.text) : [];
    for (const ref of refs) {
      const messageId = item.messageId ?? item.id;
      if (!rec.pending.some(p => p.messageId === messageId && p.kind === ref.kind && p.value === ref.value)) rec.pending.push({ ...ref, messageId, at: item.updatedAt ?? item.startedAt, attempts: 0 });
    }
  }
  const reachedKnown = rec.upstreamReview !== undefined && rec.lastOrdinal !== undefined && page.items.some(i => i.ordinal <= rec.lastOrdinal!);
  if (rec.backfill) {
    if (!page.more || !page.cursor || reachedKnown) { rec.lastOrdinal = rec.backfill.top; rec.updatedAt = rec.backfill.updatedAt; delete rec.backfill; }
    else rec.backfill.cursor = page.cursor;
  } else {
    const top = Math.max(rec.lastOrdinal ?? -1, ...page.items.map(i => i.ordinal));
    // The window did not reach what was already seen: walk the older pages until it does, or history ends.
    if (page.more && page.cursor && !reachedKnown) rec.backfill = { cursor: page.cursor, updatedAt: session.updatedAt, top };
    else { rec.lastOrdinal = top; rec.updatedAt = session.updatedAt; }
  }
  save(rec);
}

const trackerTask = ticketSchema.extend({ workspaceId: z.string().optional() });
// Confirmation and refresh distinguish native absence from a failed tracker read in the same place.
async function readTicket(tracker: Tracker, id: string, cached = false) {
  try {
    return trackerTask.parse(await tracker.task(id, undefined, cached));
  } catch (error) {
    if (error instanceof TicketNotFound) return null;
    throw error;
  }
}
// The tracker's own record for a reference, or null when the reference cannot be a ticket in this workspace.
async function lookup(c: Config, t3: T3, tracker: Tracker, cat: Catalog, threadId: string, ref: SessionRef, imports: (cat: Catalog) => Promise<Map<string, Ticket>>) {
  const created = ref.kind === 'tool' ? await toolTicketId(t3, threadId, ref.value) : ref.value;
  let task: z.infer<typeof trackerTask> | null = ref.kind === 'legacy-task'
    ? (await imports(cat)).get(ref.value) ?? null : created ? await readTicket(tracker, created) : null;
  // Old keys may now name another ticket. Search explicit source keys before applying creation-time evidence.
  if (ref.kind === 'key' && (!task || Date.parse(task.createdAt) > Date.parse(ref.at) + CLOCK_SKEW_MS)) {
    const matches = [...(await imports(cat)).values()].filter(ticket => importedTicketSource(ticket)?.key === ref.value);
    if (matches.length > 1) throw new Error('Ambiguous Kaneo source key');
    task = matches[0] ?? task;
  }
  if (!task || !ticketProject(c, cat, task)) return null;
  const source = importedTicketSource(task);
  return source ? { ...task, createdAt: source.createdAt } : task;
}

// Both confirmation and refresh publish native identity and preserve any concurrent event invalidation.
export function refreshTicket(row: SessionTicket, task: Ticket, project: Pick<CatalogProject, 'slug'>, reading: { at: string; now: number; changed: boolean }) {
  Object.assign(row, { projectId: task.projectId, key: task.key ?? `${project.slug}-${task.number}`, number: task.number,
    difficulty: task.difficulty, automationReady: task.automationReady, holdReason: task.holdReason,
    title: task.title, priority: task.priority, status: task.status, archived: task.archived, labels: (task.labels ?? []).map(l => l.name),
    refreshedAt: reading.at, refreshAfter: new Date(reading.changed ? 0 : reading.now + REFRESH_MS).toISOString(), refreshError: undefined, missing: undefined });
}

// One bounded batch: scan changed sessions, confirm pending references, refresh listed tickets, mark consumed
// ones. Returns true when work remains for another batch. Failures are recorded and never empty the list.
export async function collectSessionTickets(c: Config, store: Store, t3: T3, tracker: Tracker, budget: Budget = {}): Promise<boolean> {
  const limits = { reads: 8, lookups: 10, refreshes: 10, ...budget };
  const now = Date.now(), at = new Date(now).toISOString(), errors: SessionTicketsFailure[] = [];
  // Each table is read once per batch. Every save goes through these helpers, so later steps see earlier writes.
  const threads = new Map(store.sessionThreads().map(rec => [rec.id, rec]));
  const tickets = new Map(store.sessionTickets().map(row => [row.taskId, row]));
  const saveThread = (rec: SessionThread) => { store.saveSessionThread(rec); threads.set(rec.id, rec); };
  const saveTicket = (row: SessionTicket) => { tickets.set(row.taskId, store.saveSessionTicket(row)); };
  // A point read after a wait, for rows another writer may have dismissed or invalidated meanwhile.
  const reread = (taskId: string) => { const row = store.sessionTicket(taskId)!; tickets.set(taskId, row); return row; };
  let includeSource = sessionSourceFilter(store.jobSources(), [...threads.values()]);
  let more = false;
  let listed: Set<string> | undefined;
  // Once a tracker step meets an outage, the batch's remaining tracker reads would fail the same way; they wait for the next batch.
  let down = false;
  const fail = (failure: SessionTicketsFailure) => { errors.push(failure); if (transient(failure.cause)) down = true; };
  try {
    let reads = 0;
    const sessions = (await backgroundRead(() => t3.sessions())).filter(session => includeSource(session.id, session.title)).toSorted(recentFirst);
    listed = new Set(sessions.map(s => s.id));
    for (const session of sessions) {
      await backgroundCheckpoint();
      const stored = threads.get(session.id);
      const replay = stored?.reportVersion !== REPORT_VERSION;
      if (!replay && stored.upstreamReview !== undefined && !stored.backfill && stored.updatedAt === session.updatedAt) continue;
      if (stored?.retryAfter && Date.parse(stored.retryAfter) > now) continue;
      if (reads++ >= limits.reads) { more = true; break; }
      // The scan edits its own copy; the map changes only when the copy is saved.
      const rec: SessionThread = { ...(stored ? structuredClone(stored) : { id: session.id, pending: [] }), projectId: session.projectId, title: session.title, createdAt: session.createdAt };
      if (replay) {
        // Reuse bounded backfill for old reports; references, provenance and tombstones remain intact.
        delete rec.updatedAt; delete rec.lastOrdinal; delete rec.backfill;
        rec.reportVersion = REPORT_VERSION;
      }
      try { delete rec.retryAfter; delete rec.error; await scanSession(t3, saveThread, rec, session); }
      catch (error) {
        // Progress is untouched; the session waits before its next read so an outage cannot loop on the same sessions.
        rec.error = safeError(error); rec.retryAfter = new Date(now + RETRY_MS).toISOString();
        saveThread(rec); errors.push({ step: 'session', subject: session.title, cause: rec.error });
      }
      if (rec.backfill) more = true;
    }
  } catch (error) { errors.push({ step: 'list', cause: safeError(error) }); }
  includeSource = sessionSourceFilter(store.jobSources(), [...threads.values()]);
  let cat: Catalog | undefined;
  let imported: { catalog: Catalog; revision: number | undefined; records: Promise<Map<string, Ticket>> } | undefined;
  const imports = (catalog: Catalog) => {
    if (!imported || imported.catalog !== catalog || imported.revision !== tracker.revision) {
      const records = async () => {
        const tickets: Ticket[] = [];
        for (const project of Object.values(catalog.projects)) {
          await backgroundCheckpoint();
          tickets.push(...await backgroundRead(() => tracker.tasks(project.id, undefined, true)));
        }
        return importedTickets(tickets);
      };
      const entry = { catalog, revision: tracker.revision, records: records() };
      imported = entry;
      entry.records = entry.records.catch(error => {
        if (imported === entry) imported = undefined;
        throw error;
      });
    }
    return imported.records;
  };
  const due = [...threads.values()].filter(rec => includeSource(rec.id) && rec.upstreamReview === false && rec.pending.some(ref => !ref.retryAfter || Date.parse(ref.retryAfter) <= now)).toSorted(recentFirst);
  if (due.length) {
    try { cat = await catalog(c, store, tracker); } catch (error) { fail({ step: 'catalog', cause: safeError(error) }); }
  }
  let lookups = 0, refreshedCatalog = false;
  confirm: for (const rec of cat ? due : []) {
    for (const ref of [...rec.pending]) {
      await backgroundCheckpoint();
      if (ref.retryAfter && Date.parse(ref.retryAfter) > now) continue;
      if (lookups++ >= limits.lookups) { more = true; break; }
      try {
        const revision = tracker.revision;
        let task = await backgroundRead(() => lookup(c, t3, tracker, cat!, rec.id, ref, imports));
        // A project created since the catalog was cached is read once, fresh, before its reference is discarded.
        if (!task && !refreshedCatalog) { refreshedCatalog = true; cat = await catalog(c, store, tracker, true); task = await lookup(c, t3, tracker, cat, rec.id, ref, imports); }
        const created = task ? Date.parse(task.createdAt) : NaN;
        // Creation evidence: the ticket came into being during this session, no later than the report.
        if (task && created >= Date.parse(rec.createdAt) - CLOCK_SKEW_MS && created <= Date.parse(ref.at) + CLOCK_SKEW_MS) {
          const project = cat!.projects[task.projectId];
          const existing = tickets.get(task.id);
          const row: SessionTicket = existing ?? { taskId: task.id, projectId: task.projectId, key: `${project.slug}-${task.number}`, number: task.number, title: task.title, priority: task.priority, status: task.status, labels: [], createdAt: task.createdAt, firstSeenAt: at, refreshedAt: at, sources: [] };
          const changed = revision !== tracker.revision;
          refreshTicket(row, task, project, { at, now, changed });
          if (changed) more = true;
          if (!row.sources.some(s => s.threadId === rec.id && s.messageId === ref.messageId)) row.sources.push({ threadId: rec.id, messageId: ref.messageId, projectId: rec.projectId, title: rec.title, at: ref.at });
          saveTicket(row);
          if (!existing) store.record('session.ticket', `${row.key} was created in session ${rec.title}`, { ticketKey: row.key, taskId: row.taskId, threadId: rec.id });
        }
        rec.pending.splice(rec.pending.indexOf(ref), 1);
      } catch (error) {
        // An unfinished call is not a failure; it is read again after the usual wait.
        if (error instanceof ToolCallUnfinished) { ref.retryAfter = new Date(now + RETRY_MS).toISOString(); saveThread(rec); continue; }
        ref.attempts++; ref.error = safeError(error); ref.retryAfter = new Date(now + Math.min(ref.attempts, 12) * RETRY_MS).toISOString();
        fail(confirmFailure(ref));
      }
      saveThread(rec);
      if (down) break confirm;
    }
  }
  // A failed read keeps the row's last honest reading and waits before trying again, so an outage cannot loop on the same rows.
  const dueAt = (r: SessionTicket) => r.refreshAfter ?? new Date(Date.parse(r.refreshedAt) + REFRESH_MS).toISOString();
  const retained = () => [...tickets.values()].filter(r => !r.dismissedAt && !r.consumed && r.sources.some(s => includeSource(s.threadId, s.title)));
  if (!down && retained().length) {
    try { cat ??= await catalog(c, store, tracker); }
    catch (error) { fail({ step: 'catalog', cause: safeError(error) }); }
  }
  const trackedProject = (id: string) => !cat || !!cat.projects[id];
  if (tracker.realtime) for (const projectId of new Set(retained().map(r => r.projectId).filter(trackedProject))) {
    if (down) break;
    await backgroundCheckpoint();
    try { await backgroundRead(() => tracker.ensureProjectStream!(projectId)); }
    catch (error) { fail({ step: 'watch', cause: safeError(error) }); }
  }
  const stale = retained().filter(r => (!tracker.realtime || r.missing || r.refreshError || Date.parse(r.refreshAfter ?? '') === 0) && Date.parse(dueAt(r)) <= now).toSorted((a, b) => dueAt(a).localeCompare(dueAt(b)));
  if (tracker.realtime) for (const projectId of new Set(stale.slice(0, limits.refreshes).map(r => r.projectId).filter(trackedProject))) {
    if (down) break;
    try { await backgroundRead(() => tracker.tasks(projectId)); }
    catch (error) { fail({ step: 'snapshot', cause: safeError(error) }); }
  }
  for (const cached of stale.slice(0, limits.refreshes)) {
    if (down) break;
    await backgroundCheckpoint();
    let row = reread(cached.taskId);
    if (row.dismissedAt || row.consumed) continue;
    try {
      const revision = tracker.revision;
      let task = await backgroundRead(() => readTicket(tracker, cached.taskId, trackedProject(cached.projectId)));
      row = reread(cached.taskId);
      if (row.dismissedAt || row.consumed) continue;
      let project: CatalogProject | undefined;
      if (task) {
        cat ??= await catalog(c, store, tracker);
        if (!cat.projects[task.projectId] && !refreshedCatalog) { refreshedCatalog = true; cat = await catalog(c, store, tracker, true); }
        project = ticketProject(c, cat, task);
        // Archived/deleted projects and tickets outside their catalog workspace are no longer list members.
        if (!project) task = null;
      }
      if (!task) {
        row.missing = true; delete row.refreshError;
        row.refreshAfter = new Date(revision !== tracker.revision ? 0 : now + RETRY_MS).toISOString();
        if (revision !== tracker.revision) more = true;
        saveTicket(row);
        continue;
      }
      row = reread(cached.taskId);
      if (row.dismissedAt || row.consumed) continue;
      refreshTicket(row, task, project!, { at, now, changed: revision !== tracker.revision });
      if (revision !== tracker.revision) more = true;
    } catch (error) { row.refreshError = safeError(error); row.refreshAfter = new Date(now + RETRY_MS).toISOString(); fail({ step: 'refresh', subject: row.key, cause: row.refreshError }); }
    saveTicket(row);
  }
  if (!down && stale.length > limits.refreshes) more = true;
  // The first launched job per ticket, in creation order.
  const starts = new Map<string, string>();
  for (const job of store.jobSummaries('tickets')) if (job.taskId && launched(job) && !starts.has(job.taskId)) starts.set(job.taskId, job.id);
  for (const row of [...tickets.values()].filter(r => !r.consumed)) {
    const jobId = starts.get(row.taskId);
    if (jobId) { row.consumed = { jobId, at }; saveTicket(row); }
  }
  if (errors.length) recordSessionTicketsFailure(store, errors);
  else {
    store.set('sessionTickets:at', at);
    // A reference whose last lookup failed is still unresolved; the notice stays until a retry succeeds or the read is dropped.
    // A session T3 no longer lists is never read again, so its old read failure is not a current one.
    const lingering = [
      ...[...threads.values()].filter(rec => includeSource(rec.id)).flatMap(rec => [...rec.pending.filter(ref => ref.error).map(confirmFailure), ...(rec.error && listed?.has(rec.id) ? [{ step: 'session' as const, subject: rec.title, cause: rec.error }] : [])]),
      ...retained().filter(row => row.refreshError).map(row => ({ step: 'refresh' as const, subject: row.key, cause: row.refreshError! })),
    ];
    publishFailures(store, lingering, JSON.parse(store.get('sessionTickets:error') || 'null')?.at ?? at);
  }
  return more;
}

// One failed step of a batch. The notice collapses steps with the same kind and cause into one problem, so an
// outage reads as one plain line rather than a list of IDs; the affected tickets or sessions and the tracker's own
// wording stay with the problem for its details.
export interface SessionTicketsFailure { step: keyof typeof STEPS; subject?: string; cause: string }
export interface SessionTicketsProblem { title: string; cause: string; raw: string[]; subjects: string[] }
export interface SessionTicketsError { at: string; message: string; problems?: SessionTicketsProblem[] }
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const STEPS = {
  start: () => "Couldn't start reading sessions",
  list: () => "Couldn't list T3 sessions",
  session: (n: number) => `Couldn't read ${plural(n, 'T3 session')}`,
  catalog: () => "Couldn't read Kanvil projects",
  confirm: (n: number) => `Couldn't confirm ${plural(n, 'reported ticket')}`,
  watch: () => "Couldn't watch Kanvil for ticket changes",
  snapshot: () => "Couldn't read a Kanvil project's tickets",
  refresh: (n: number) => `Couldn't refresh ${plural(n, 'listed ticket')}`,
};
// A stream that is reconnecting is not something the operator can fix; say what it is.
const plainCause = (cause: string) => /^Kanvil (?:project |event )?stream (?:is not synchronized|unavailable)$/.test(cause) ? 'Kanvil live updates are reconnecting' : cause;
// Outages, timeouts and stream reconnects clear on their own; rejections, bad data and configuration errors do not.
const transient = (cause: string) => /HTTP 5\d\d\b|TimeoutError|Tracker connection failed|Tracker (?:project |event )?stream (?:is not synchronized|unavailable)|UND_ERR_|ECONNRE(?:SET|FUSED)|ETIMEDOUT|EHOSTUNREACH|EAI_AGAIN/.test(cause);
const confirmFailure = (ref: SessionRef): SessionTicketsFailure => ({ step: 'confirm', subject: ref.value, cause: ref.error! });

export function sessionTicketsError(at: string, failures: SessionTicketsFailure[]): SessionTicketsError {
  const problems = [...Map.groupBy(failures, f => `${f.step} ${plainCause(f.cause)}`).values()].map(g => {
    const subjects = [...new Set(g.flatMap(f => f.subject ?? []))], cause = plainCause(g[0].cause);
    return { title: STEPS[g[0].step](subjects.length), cause, raw: [...new Set(g.map(f => f.cause))].filter(r => r !== cause), subjects: subjects.slice(0, 20) };
  });
  return { at, message: problems.map(p => `${p.title}: ${p.cause}`).join('. '), problems };
}

// A failure the page must show: from a batch, or from the service when a batch could not start at all.
export function recordSessionTicketsFailure(store: Store, failures: SessionTicketsFailure[]) {
  const at = new Date().toISOString();
  publishFailures(store, failures, at);
  log('session-tickets-failed', { message: sessionTicketsError(at, failures).message, failures });
}
// Transient failures join the notice only once the outage has outlasted the grace period; others join at once.
function publishFailures(store: Store, failures: SessionTicketsFailure[], at: string) {
  const now = Date.now(), since = failures.some(f => transient(f.cause)) ? Number(store.get('sessionTickets:outageSince')) || now : 0;
  store.set('sessionTickets:outageSince', since ? String(since) : '');
  const shown = failures.filter(f => !transient(f.cause) || now - since >= OUTAGE_GRACE_MS);
  store.set('sessionTickets:error', shown.length ? JSON.stringify(sessionTicketsError(at, shown)) : '');
}

// Remove an entry from the list, and keep it out. The ticket, its runs and automatic scheduling are untouched.
export function dismissSessionTicket(store: Store, taskId: string) {
  const row = store.sessionTicket(taskId);
  if (!row) throw new Error('That ticket is not on the session list');
  if (!row.dismissedAt) {
    row.dismissedAt = new Date().toISOString(); store.saveSessionTicket(row);
    store.record('session.dismissed', `${row.key} was removed from Session tickets`, { ticketKey: row.key, taskId });
  }
  return { ok: true, taskId };
}

/** Why Factory cannot start a ticket in this project, or null. */
export const projectUnavailable = (project: Project | undefined) => !project ? 'Project not configured in Factory' : null;

// The list as the page shows it: actionable, not dismissed, not consumed by a confirmed Factory start, in priority order.
export function sessionTicketStatus(c: Config, store: Store) {
  const started = startedTickets(store), cat = JSON.parse(store.get('sessionCatalog') ?? 'null') as Catalog | null;
  const includeSource = sessionSourceFilter(store.jobSources(), store.sessionThreads());
  const rows = store.sessionTickets(true).filter(r => !started(r.taskId)).flatMap(r => {
    const bySession = new Map<string, SessionSource>();
    for (const source of r.sources) {
      if (!includeSource(source.threadId, source.title)) continue;
      const previous = bySession.get(source.threadId);
      if (!previous || source.at > previous.at) bySession.set(source.threadId, source);
    }
    const sources = [...bySession.values()];
    if (!sources.length) return [];
    const project = c.projects.find(p => p.trackerProjectId === r.projectId), known = cat?.projects[r.projectId];
    const ready = project?.readyStatuses ?? known?.ready;
    if (ready && !ready.includes(r.status)) return [];
    let difficulty: ReturnType<typeof ticketDifficulty>;
    try { difficulty = 'difficulty' in r ? r.difficulty ?? undefined : ticketDifficulty(r.labels.map(name => ({ name }))); } catch { difficulty = undefined; }
    const name = project?.name ?? known?.name ?? r.projectId;
    return [{ taskId: r.taskId, projectId: r.projectId, project: name, key: r.key, number: r.number, title: r.title, priority: r.priority, status: r.status, labels: r.labels, difficulty, automationReady: r.automationReady, createdAt: r.createdAt, refreshedAt: r.refreshedAt, refreshError: r.refreshError ?? null,
      sources: sources.map(s => ({ threadId: s.threadId, messageId: s.messageId, title: s.title, at: s.at })),
      unavailable: projectUnavailable(project) }];
  }).toSorted((a, b) => (PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)) || a.key.replace(/-\d+$/, '').localeCompare(b.key.replace(/-\d+$/, '')) || a.number - b.number);
  return { at: store.get('sessionTickets:at') || null, error: JSON.parse(store.get('sessionTickets:error') || 'null') as SessionTicketsError | null, rows };
}
