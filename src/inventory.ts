import { z } from 'zod';
import { isHoldCode, optionValues, DIFFICULTIES, type HoldCode } from '../web/lib/format.js';
import { SUPPORTED_DRIVERS, type Config, type Project } from './config.ts';
import { openPullRequests, repositoryRefs, ticketArtifacts, conflictingRefs } from './git-verify.ts';
import type { Outcome } from './log.ts';
import { sourcePaths, taskHold, withoutHold, taskDifficulty, ticketLabelRank, compareTicketPriority, threadsReferencingTicket, selectTicket, queueOrder, acceptsDifficulty, type Hold, type Candidate, type TicketPriority } from './policy.ts';
import { backgroundRead, readAll, backgroundCheckpoint } from './read-context.ts';
import { DEFAULT_MONITORING_TIMEOUT_MINUTES, type Runtime, type RuntimeRun } from './runtime.ts';
import { planTickets, type Store, type Job, type TicketLaunchBlock } from './store.ts';
import { epicCatalog, listTickets, TicketNotFound, relationsSchema, type Ticket, type Epic, type Tracker } from './tracker.ts';

// The owner used this provider too recently for ticket and discovery work; reviews ignore it.
export const idleBlocked = (c: Config, activity: { active: boolean; idleMinutes: number }) => activity.active || activity.idleMinutes < c.idleMinutes;
const activityClock = (driver: string) => driver === 'claudeAgent' ? 'lastPersonalActivity.v3' : `lastPersonalActivity.${driver}.v3`;
/** The earliest future moment the clock alone can change a quiet decision: a reported quota window resets, a provider's idle window ends or a discovery cooldown ends. */
export function nextDeadline(c: Config, store: Store, decision: Outcome & { quota?: { windows?: { resetsAt?: string }[] } }, now = Date.now()): number {
  const resets = (d: typeof decision): (string | undefined)[] => [d.quota, ...((d.streams ?? []) as typeof decision[]).map(s => s.quota)].flatMap(q => q?.windows?.map(w => w.resetsAt) ?? [])
    .concat(((d.dispatches ?? []) as typeof decision[]).flatMap(resets));
  const idle = SUPPORTED_DRIVERS.map(driver => Date.parse(store.get(activityClock(driver)) ?? '') + c.idleMinutes * 60_000);
  const cooldowns = c.projects.map(project => Number(store.get(`discoveryAfter:${project.trackerProjectId}`) ?? 0));
  return Math.min(...[...resets(decision).map(at => Date.parse(at ?? '')), ...idle, ...cooldowns].filter(at => at > now));
}
export async function personalActivity(runtime: Runtime, threads: readonly RuntimeRun[], jobs: Job[], store: Store, monitoringTimeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES, driver = 'claudeAgent', instances = new Map<string, string>(), persist = true) {
  // Old polling-based timestamps can be inflated by passive commands and stale child markers. Rebuild once
  // from T3's actual events, then retain this corrected clock across archiving/restarts.
  const clockKey = activityClock(driver);
  const autonomousRoots = runtime.autonomousRunIds ?? [];
  const scopeKey = `personalActivityScope.${driver}`, scope = JSON.stringify([...new Set(autonomousRoots)].sort());
  const rebuild = store.get(scopeKey) !== scope;
  let last = (!rebuild && store.get(clockKey)) || '1970-01-01T00:00:00.000Z';
  const owned = new Map(jobs.map(j => [j.threadId, j]));
  // Completed threads still distinguish a Forge launch from an owner's reply.
  const matchesDriver = (t: RuntimeRun) => (instances.get(t.providerInstanceId) ?? t.providerInstanceId) === driver || t.modelProviderId === driver;
  const missing = threads.filter(t => matchesDriver(t) && !owned.has(t.id)).map(t => t.id);
  for (const job of store.jobsByIds(store.jobIdsForThreads(missing))) owned.set(job.threadId, job);
  const threadsById = new Map(threads.map(t => [t.id, t]));
  const autonomous = new Set(autonomousRoots);
  const children = new Map<string, string[]>();
  for (const t of threads) {
    const parent = t.subagentOf;
    if (!parent) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(t.id);
  }
  for (const id of autonomous) {
    for (const child of children.get(id) ?? []) autonomous.add(child);
    for (const task of threadsById.get(id)?.backgroundWork ?? []) {
      if (typeof task.childRunId === 'string') autonomous.add(task.childRunId);
    }
  }
  let active = false;
  for (const t of threads) {
    if (autonomous.has(t.id)) continue;
    if (!matchesDriver(t)) continue;
    const job = owned.get(t.id);
    if (job?.state === 'dismissed' && t.settlement === 'settled' && t.phase(monitoringTimeoutMinutes) !== 'executing') continue;
    if ((!job || ['complete', 'dismissed'].includes(job.state)) && t.providerExecuting(monitoringTimeoutMinutes, threadsById)) {
      active = true; last = new Date().toISOString();
    }
    if (job) {
      // T3 responses resume directly. Count replies even in already-completed Forge threads.
      if (store.get(`seenOwned:${t.id}`) !== t.updatedAt) {
        const detail = await backgroundRead(() => runtime.detail(t.id));
        const personal = detail.messages.filter(m => m.role === 'user' && m.id !== job.messageId && !job.automationMessageIds?.includes(m.id));
        const latest = [...personal.map(m => m.createdAt), ...detail.responses.map(a => a.createdAt)].sort().at(-1);
        if (latest && latest > (job.lastPersonalActivity ?? '')) {
          job.lastPersonalActivity = latest;
          if (persist) store.save({ ...store.job(job.id)!, lastPersonalActivity: latest });
        }
        if (persist) store.set(`seenOwned:${t.id}`, t.updatedAt);
      }
      if (job.lastPersonalActivity && job.lastPersonalActivity > last) last = job.lastPersonalActivity;
      if (['complete', 'dismissed'].includes(job.state) && job.lastPersonalActivity && t.latestRunCompletedAt && t.latestRunCompletedAt > last) last = t.latestRunCompletedAt;
      continue;
    }
    // A personal CI/test watcher consumes no Claude turn and must not renew idle time.
    if (t.latestRunCompletedAt && t.latestRunCompletedAt > last) last = t.latestRunCompletedAt;
    if (t.latestUserMessageAt && t.latestUserMessageAt > last) last = t.latestUserMessageAt;
    // An approval response can resume a turn without updating latestUserMessageAt.
    const seenKey = `seenPersonal.v3:${t.id}`;
    const seen = rebuild ? undefined : store.get(seenKey);
    if (t.updatedAt !== seen && Date.parse(t.updatedAt) > Date.now() - 86_400_000) {
      const detail = await backgroundRead(() => runtime.detail(t.id));
      for (const a of detail.responses) if (a.createdAt > last) last = a.createdAt;
      if (persist) store.set(seenKey, t.updatedAt);
    }
  }
  if (persist) {
    store.set('lastPersonalActivity', last);
    store.set(clockKey, last);
    store.set(scopeKey, scope);
  }
  return { active, last, idleMinutes: Math.max(0, (Date.now() - Date.parse(last)) / 60_000) };
}

// personalActivity's per-thread markers outlive threads deleted in T3. Once a day, drop those of threads T3 no longer
// lists, active or archived. A thread that returns costs one more detail read, like a new one. A failed read retries next wake.
export async function pruneActivityMarkers(runtime: Runtime, store: Store) {
  if (Date.now() - (Date.parse(store.get('activityMarkersPrunedAt') ?? '') || 0) < 86_400_000) return;
  const listed = (await backgroundRead(() => runtime.inventorySnapshot())).runs.map(thread => thread.id);
  for (const prefix of ['seenOwned:', 'seenPersonal.v3:']) store.deleteUnlisted(prefix, listed);
  store.set('activityMarkersPrunedAt', new Date().toISOString());
}

const READ_CONCURRENCY = 6;

// Limit I/O, rather than recursive walks, so deep or shared ancestry cannot deadlock.
export function readLimiter() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(read: () => Promise<T>): Promise<T> => {
    if (active < READ_CONCURRENCY) active++;
    else await new Promise<void>(resolve => waiting.push(resolve));
    try { return await read(); }
    finally { const next = waiting.shift(); if (next) next(); else active--; }
  };
}

// Retain successful/shared reads, but let a cancelled or failed read be retried in a fresh context.
export function cachedRead<T>(cache: Map<string, Promise<T>>, id: string, read: () => Promise<T>): Promise<T> {
  if (!cache.has(id)) cache.set(id, read().catch(error => { cache.delete(id); throw error; }));
  return cache.get(id)!;
}

export const taskOwners = (jobs: Job[]) => new Map(jobs.filter(job => !['complete', 'dismissed'].includes(job.state)).map(job => [job.taskId, job]));

export interface Skipped extends TicketLaunchBlock { code: HoldCode; key: string; id?: string; blockedBy?: string[]; ticket?: Candidate; holdReason?: string }

export type Queue = Omit<Awaited<ReturnType<typeof inventory>>, 'onHold'> & { onHold?: Skipped[] };
export type QueueRead = Pick<Queue, 'ready' | 'skipped' | 'onHold'>;

// The dependency rules every start obeys: unfinished blockers (a parent's count for its subtasks) and an umbrella's open children.
export function dependencyRules(rels: (id: string) => Promise<z.infer<typeof relationsSchema>>, done: (id: string) => Promise<boolean>, limit = readLimiter()) {
  const relations = new Map<string, Promise<z.infer<typeof relationsSchema>>>(), finished = new Map<string, Promise<boolean>>();
  const relationsFor = (id: string) => cachedRead(relations, id, () => limit(() => rels(id)));
  const isDone = (id: string) => cachedRead(finished, id, () => limit(() => done(id)));
  const blockersOf = async (id: string, ancestors = new Set<string>()): Promise<string[] | 'cycle'> => {
    if (ancestors.has(id)) return 'cycle';
    const visited = new Set([...ancestors, id]);
    const found = await readAll((await relationsFor(id)).map(async r => {
      if (r.relationType === 'blocks' && r.targetTaskId === id && !await isDone(r.sourceTaskId)) return [r.sourceTaskId];
      if (r.relationType === 'subtask' && r.targetTaskId === id) return blockersOf(r.sourceTaskId, visited);
      return [];
    }));
    if (found.some(value => value === 'cycle')) return 'cycle';
    return [...new Set(found.flatMap(value => value === 'cycle' ? [] : value))];
  };
  const openChildren = async (id: string) => {
    const children = await readAll((await relationsFor(id)).filter(r => r.relationType === 'subtask' && r.sourceTaskId === id).map(async r => await isDone(r.targetTaskId) ? [] : [r.targetTaskId]));
    return [...new Set(children.flat())];
  };
  return { blockersOf, openChildren };
}

// Unnamed scheduling never takes a ticket from a running Epic, so the model and overrides chosen for the Epic always apply.
export const NO_DIFFICULTY_HOLD: Hold = { code: 'difficulty-missing', reason: 'Ticket needs a native difficulty before dispatch' };
export const QUEUED_RUN_HOLD: Hold = { code: 'queued-run', reason: 'Waits for its queued run' }, NOT_INCLUDED_HOLD: Hold = { code: 'project-not-included', reason: 'Its project is not included in Forge' };
export const activeEpicPlans = (store: Store) => store.plans('active').filter(plan => plan.epic);
function runningPlanHold(store: Store) {
  const active = activeEpicPlans(store);
  const queued = new Set(store.plans('active').filter(plan => plan.queued).flatMap(plan => planTickets(plan).map(ticket => ticket.id)));
  const epics = new Set(active.map(plan => plan.epic!.id)), tickets = new Set(active.flatMap(plan => plan.tickets.map(ticket => ticket.id)));
  return (ticket: Pick<Ticket, 'id' | 'epicId'>): Hold | undefined => queued.has(ticket.id) ? QUEUED_RUN_HOLD : tickets.has(ticket.id) || ticket.epicId && epics.has(ticket.epicId) ? { code: 'epic-running', reason: 'Runs with its Epic' } : undefined;
}
// An archived Epic can never start, so its members are not held for it. An unreadable catalog holds every member.
const unstartedEpicHold = (epics: Epic[] | undefined) => (ticket: Pick<Ticket, 'epicId'>): Hold | undefined =>
  ticket.epicId && !epics?.find(epic => epic.id === ticket.epicId)?.archived ? { code: 'epic-not-started', reason: 'Waits for its Epic to start' } : undefined;
// Why unnamed scheduling leaves a ticket to its Epic. `epics` is the catalog read when the setting is on.
export function epicHold(c: Config, store: Store, epics?: Epic[]) {
  const running = runningPlanHold(store), unstarted = unstartedEpicHold(epics);
  return (ticket: Pick<Ticket, 'id' | 'epicId'>) => running(ticket) ?? (c.holdEpicTicketsUntilStarted ? unstarted(ticket) : undefined);
}

export function ticketStateBlock(project: Project, task: Ticket, owned?: Pick<Job, 'state'>): Hold | undefined {
  return !project.readyStatuses.includes(task.status) ? { code: 'ticket-status', reason: `Ticket is ${task.status}; it must be in ${project.readyStatuses.join(' or ')}` }
    : owned ? { code: 'ticket-owned', reason: `Ticket already has a ${owned.state} Forge run` } : taskHold(task);
}

export async function inventory(c: Config, tracker: Tracker, threads: readonly RuntimeRun[], jobs: Job[], store: Store, ticketKey?: string, { persist = true, ignoredDone, off = false, answered = false }: { persist?: boolean; ignoredDone?: ReadonlySet<string>; off?: boolean; answered?: boolean } = {}) {
  // A project's switch stops only work Forge picks itself; a named ticket comes from any configured project.
  // `off` reads the projects left out of automatic work instead, for the list the owner starts from.
  // `answered` judges a named ticket as if its hold were already cleared.
  const projects = ticketKey ? c.projects : c.projects.filter(p => p.enabled !== off);
  const heldForEpic = ticketKey ? () => undefined : off ? runningPlanHold(store) : epicHold(c, store, c.holdEpicTicketsUntilStarted ? await epicCatalog(tracker).catch(() => undefined) : undefined);
  const all = new Map<string, Ticket>();
  const listedProjects = ticketKey ? projects.filter(p => ticketKey.startsWith(`${p.key}-`)) : projects;
  // Only ready columns can yield work; a named ticket is read from every column so its real status can be reported.
  await readAll(listedProjects.map(async p => {
    try {
      const tasks = ticketKey ? [await tracker.findTask(ticketKey, p.trackerProjectId)] : await listTickets(tracker, p.trackerProjectId, p.readyStatuses);
      for (const task of tasks) all.set(task.id, answered ? withoutHold(task) : task);
    } catch (error) { if (!(ticketKey && error instanceof TicketNotFound)) throw error; }
  }));
  const owned = taskOwners(jobs);
  const ready: Candidate[] = [], skipped: Skipped[] = [];
  // Tickets Kanvil itself holds, listed for the owner. They stay out of `skipped`, whose reasons steer discovery and are logged.
  const onHold: Skipped[] = [];
  const queueTicket = (task: Ticket, key: string): Candidate => {
    let difficulty: Candidate['difficulty'];
    try { difficulty = taskDifficulty(task); } catch { /* Keep the classification refusal. */ }
    return { id: task.id, key, projectId: task.projectId, title: task.title, createdAt: task.createdAt, priority: task.priority, difficulty, automationReady: task.automationReady, epicId: task.epicId ?? null, labels: task.labels ?? [] };
  };
  const potential = [...all.values()].filter(t => {
    const p = projects.find(p => p.trackerProjectId === t.projectId)!;
    const key = `${p.key}-${t.number}`;
    if (ticketKey && key !== ticketKey) return false;
    const hold = ticketStateBlock(p, t, owned.get(t.id));
    if (hold && ticketKey) skipped.push({ key, ...hold, id: t.id });
    else if (hold && p.readyStatuses.includes(t.status) && !owned.has(t.id) && !t.archived) onHold.push({ key, id: t.id, ticket: queueTicket(t, key),
      // The Queue page groups rows by `reason`, so a hold's own words, different for each ticket, travel beside it.
      ...hold, ...t.holdReason ? { reason: 'On hold', holdReason: t.holdReason } : t.automationReady ? {} : { reason: 'Agent work is not enabled' } });
    return !hold;
  });
  if (ticketKey && ![...all.values()].some(t => `${projects.find(p => p.trackerProjectId === t.projectId)!.key}-${t.number}` === ticketKey)) skipped.push({ key: ticketKey, code: 'ticket-not-found', reason: 'Ticket was not found in its project' });
  // Caches hold promises so concurrent lookups of one task share a single read. Cancelled blockers always count as finished.
  const finalStatuses = new Map<string, Promise<string[]>>(c.projects.map(p => [p.trackerProjectId, Promise.resolve([...p.doneStatuses, 'cancelled'])]));
  const fetched = new Map<string, Promise<Ticket>>();
  const getTask = (id: string): Promise<Ticket> => {
    const known = all.get(id);
    if (known) return Promise.resolve(known);
    return cachedRead(fetched, id, () => tracker.task(id, undefined, true).then(task => { all.set(id, task); return task; }));
  };
  const isDone = async (id: string) => {
    if (ignoredDone?.has(id)) return true;
    const task = await getTask(id);
    const statuses = await cachedRead(finalStatuses, task.projectId, () => tracker.columns(task.projectId).then(r => z.array(z.object({ slug: z.string(), isFinal: z.boolean() }).passthrough()).parse(r).filter(c => c.isFinal).map(c => c.slug)));
    return statuses.includes(task.status);
  };
  const relationCache = new Map<string, Promise<z.infer<typeof relationsSchema>>>();
  const nativeLeaf = (task: Ticket) => task.version !== undefined && task.readiness?.ready === true;
  const relationsFor = (id: string) => cachedRead(relationCache, id, async () => {
    const task = await getTask(id);
    return relationsSchema.parse(await tracker.relations(id, false, !nativeLeaf(task), task));
  });
  // Read only after local and dependency checks pass. Keep captures across all batches in this inventory.
  const refs = new Map<string, Promise<string>>(), prs = new Map<string, ReturnType<typeof openPullRequests>>();
  const limit = readLimiter();
  const { blockersOf, openChildren } = dependencyRules(relationsFor, isDone, limit);
  const priorityFor = (task: Ticket, project: Project): TicketPriority => ({ priority: task.priority, labelRank: ticketLabelRank(task.labels ?? [], project.priorityLabels) });
  const inheritedPriority = async (task: Ticket, project: Project): Promise<TicketPriority> => {
    let priority = priorityFor(task, project);
    const pending = [task.id], visited = new Set<string>();
    while (pending.length) {
      const id = pending.pop()!;
      if (visited.has(id)) continue;
      visited.add(id);
      for (const relation of await limit(() => relationsFor(id))) {
        if (relation.relationType !== 'blocks' || relation.sourceTaskId !== id) continue;
        const dependent = await limit(() => getTask(relation.targetTaskId)).catch(() => undefined);
        const owner = dependent && projects.find(p => p.trackerProjectId === dependent.projectId);
        if (!dependent || !owner || owner.doneStatuses.includes(dependent.status) || dependent.status === 'cancelled') continue;
        const downstream = priorityFor(dependent, owner);
        if (compareTicketPriority(downstream, priority) < 0) priority = downstream;
        pending.push(dependent.id);
      }
    }
    return priority;
  };
  // Tickets are examined concurrently (bounded) and recorded in their original order.
  type Verdict = Skipped | { candidate: Candidate };
  const examine = async (t: Ticket): Promise<Verdict> => {
    const p = projects.find(p => p.trackerProjectId === t.projectId)!;
    const key = `${p.key}-${t.number}`;
    const hold = taskHold(t);
    if (hold) return { key, id: t.id, ...hold };
    const leftToEpic = heldForEpic(t);
    if (leftToEpic) return { key, id: t.id, ...leftToEpic };
    let difficulty: Candidate['difficulty'];
    try { difficulty = taskDifficulty(t); }
    catch { return { key, id: t.id, code: 'difficulty-conflict', reason: 'Conflicting difficulty labels' }; }
    if (!difficulty) return { key, id: t.id, ...NO_DIFFICULTY_HOLD };
    let held: Hold | undefined;
    const blockers = await blockersOf(t.id), blockedBy: string[] = blockers === 'cycle' ? [] : blockers;
    if (blockers === 'cycle' || blockers.length) held = { code: 'blocked', reason: 'Ticket or ancestor has an unfinished blocker or relation cycle' };
    const children = nativeLeaf(t) ? [] : await openChildren(t.id);
    if (children.length) { held = { code: 'umbrella', reason: 'Umbrella has unfinished children; select leaves instead' }; blockedBy.push(...children); }
    const candidate = async (): Promise<Candidate> => ({ id: t.id, projectId: t.projectId, key, title: t.title, paths: sourcePaths(t), createdAt: t.createdAt, difficulty, automationReady: t.automationReady, labels: t.labels ?? [], epicId: t.epicId ?? null, ...await inheritedPriority(t, p) });
    // A blocked ticket keeps what the queue needs to place it behind its blockers.
    if (held && blockedBy.length) return { key, id: t.id, ...held, blockedBy, ticket: await candidate() };
    if (held) return { key, id: t.id, ...held };
    // Earlier work holds the rest back. The code and evidence let the owner start a reconcile run from the row.
    const [branches, pulls] = await readAll([
      cachedRead(refs, p.repoPath, () => repositoryRefs(p, store)),
      cachedRead(prs, p.githubRepo, () => openPullRequests(p, store)),
    ]);
    let artifacts = { branches: new Map<string, string>(), inactiveThreads: new Set<string>(), openPR: false };
    try { artifacts = await ticketArtifacts(p, key, t.id, threads, jobs, store, Promise.resolve(pulls), persist); }
    catch { held = { code: 'work-unverified', reason: 'Previous work could not be verified; inspect its PR and worktree before restarting' }; }
    const live = threadsReferencingTicket(threads, p.runtimeProjectId, key).filter(thread => !artifacts.inactiveThreads.has(thread.id)).map(thread => thread.id);
    const named = conflictingRefs(key, branches, artifacts.branches);
    if (!held && live.length) held = { code: 'existing-thread', reason: 'Existing T3 thread or branch references this ticket' };
    if (!held) {
      if (named.length) held = { code: 'existing-branch', reason: 'Existing Git branch references this ticket' };
      if (artifacts.openPR) held = { code: 'existing-pull-request', reason: 'Existing open PR references this ticket' };
    }
    if (held) return { key, id: t.id, ...held, conflict: 'artifacts', evidence: { threads: live, refs: named, openPR: artifacts.openPR } };
    return { candidate: await candidate() };
  };
  const verdicts: Verdict[] = new Array(potential.length);
  for (let start = 0; start < potential.length; start += READ_CONCURRENCY) {
    await backgroundCheckpoint();
    const batch = await backgroundRead(() => readAll(potential.slice(start, start + READ_CONCURRENCY).map(examine)));
    batch.forEach((verdict, i) => { verdicts[start + i] = verdict; });
  }
  for (const v of verdicts) {
    if ('candidate' in v) ready.push(v.candidate);
    else {
      const task = all.get(v.id!)!;
      skipped.push({ ...v, ticket: { ...queueTicket(task, v.key), ...v.ticket, labels: task.labels ?? [] } });
    }
  }
  return { ready, skipped, onHold, selected: selectTicket(ready, store.get('lastProject'), projects.map(p => p.trackerProjectId)) };
}

// Prepared rows are selection hints. The shared final boundary still authorizes the selected ticket.
export function preparedInventory(c: Config, store: Store, jobs = store.activeJobs()): Queue | undefined {
  let value: unknown;
  try { value = JSON.parse(store.get('upNext') ?? 'null'); } catch { return; }
  const rows = z.object({ tickets: z.array(z.unknown()), held: z.array(z.object({ key: z.string(), code: z.custom<HoldCode>(isHoldCode), reason: z.string() })) }).safeParse(value);
  if (!rows.success) return;
  const rowSchema = z.object({ id: z.string(), key: z.string(), projectId: z.string(), title: z.string(), paths: z.array(z.string()), priority: z.string(), createdAt: z.string(), difficulty: z.enum(optionValues(DIFFICULTIES)), automationReady: z.literal(true), labelRank: z.number().nullable().optional(), labels: z.array(z.string()), after: z.array(z.string()) });
  const ready: Candidate[] = [], owned = taskOwners(jobs), running = runningPlanHold(store);
  for (const row of rows.data.tickets) {
    const parsed = rowSchema.safeParse(row);
    if (!parsed.success) return; // Older projections are warmed once, not silently reinterpreted.
    const task = parsed.data;
    if (owned.has(task.id) || running(task) || task.after.length || !c.projects.some(project => project.enabled && project.trackerProjectId === task.projectId && task.key.startsWith(project.key + '-'))) continue;
    ready.push({ ...task, labelRank: task.labelRank ?? undefined, labels: task.labels.map(name => ({ name })) });
  }
  return { ready, skipped: rows.data.held, selected: undefined };
}

// One list of the Queue page: its tickets in order, which automatic model would take each, and the held ones.
// A blocked ticket whose blockers are all queued ahead of it or already running joins the queue behind them.
function queueRows(c: Config, store: Store, queue: QueueRead, projects: Project[], activeJobs: Job[]) {
  const owned = new Set(activeJobs.map(job => job.taskId));
  const order: (Candidate & { after?: string[] })[] = queueOrder(queue.ready.filter(ticket => !owned.has(ticket.id)), store.get('lastProject'), projects.map(p => p.trackerProjectId));
  const placed = new Map(order.map(t => [t.id, t.key]));
  for (const j of activeJobs) if (j.taskId) placed.set(j.taskId, j.ticketKey ?? j.taskId);
  const blocked = queue.skipped.filter((s): s is Skipped & { ticket: Candidate; blockedBy: string[] } => !!s.ticket && !!s.blockedBy?.length);
  const projected = new Set<string>();
  for (let round = blocked.filter(s => !placed.has(s.ticket.id) && s.blockedBy.every(id => placed.has(id))); round.length; round = blocked.filter(s => !placed.has(s.ticket.id) && s.blockedBy.every(id => placed.has(id)))) {
    for (const s of round.toSorted((a, b) => compareTicketPriority(a.ticket, b.ticket) || a.ticket.createdAt.localeCompare(b.ticket.createdAt))) {
      order.push({ ...s.ticket, after: s.blockedBy.map(id => placed.get(id)!) });
      placed.set(s.ticket.id, s.ticket.key); projected.add(s.ticket.id);
    }
  }
  const heldRow = (s: Skipped) => ({ key: s.key, code: s.code, reason: s.reason, ...(s.holdReason ? { holdReason: s.holdReason } : {}), ...(s.conflict ? { conflict: s.conflict, evidence: s.evidence } : {}), ...(s.ticket ? { projectId: s.ticket.projectId, title: s.ticket.title, priority: s.ticket.priority, difficulty: s.ticket.difficulty, automationReady: s.ticket.automationReady, labels: (s.ticket.labels ?? []).map(l => l.name), epicId: s.ticket.epicId ?? null } : {}) });
  return {
    tickets: order.map(t => {
      const preset = c.models.find(m => m.automatic && acceptsDifficulty(m, t));
      return { id: t.id, key: t.key, title: t.title ?? '', paths: t.paths, projectId: t.projectId, createdAt: t.createdAt, difficulty: t.difficulty, automationReady: t.automationReady, priority: t.priority, labels: (t.labels ?? []).map(l => l.name), labelRank: t.labelRank, after: t.after ?? [], epicId: t.epicId ?? null, model: preset?.name ?? null, modelId: preset?.id ?? null };
    }),
    held: queue.skipped.filter(s => !s.id || !projected.has(s.id) && !owned.has(s.id)).map(heldRow),
    onHold: (queue.onHold ?? []).map(heldRow),
  };
}
// Publish what Forge would start next. `manual` holds the projects left out of automatic work apart, because admission starts
// from `tickets`; null keeps the rows of the last read that worked.
export function upNext(c: Config, store: Store, queue: QueueRead, manual: QueueRead | null = { ready: [], skipped: [] }) {
  const activeJobs = store.activeJobs(), stored = store.get('upNext'), previous = manual ? null : JSON.parse(stored ?? 'null');
  const off = c.projects.filter(p => !p.enabled), kept = (rows: { projectId?: string }[] = []) => rows.filter(row => off.some(p => p.trackerProjectId === row.projectId));
  const result = {
    ...queueRows(c, store, queue, c.projects.filter(p => p.enabled), activeJobs),
    manual: manual ? queueRows(c, store, manual, off, activeJobs) : { tickets: kept(previous?.manual?.tickets), held: kept(previous?.manual?.held), onHold: kept(previous?.manual?.onHold) },
  };
  // Only the leading timestamp varies on a quiet pass. Reuse the serialized rows for publication.
  const rows = JSON.stringify(result).slice(1);
  const before = stored?.match(/^\{"at":"([^"]+)",/);
  if (stored && before && stored.slice(before[0].length) === rows) return { at: before[1], ...result };
  const at = new Date().toISOString();
  store.set('upNext', `{"at":"${at}",${rows}`);
  return { at, ...result };
}
