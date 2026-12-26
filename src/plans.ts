import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { QUOTA_HOLDS, isHoldCode } from '../web/lib/format.js';
import { overridableLimits, providerDisplayName, type OverridableLimit, type Config, type OverrideLimits, type DispatchProvider } from './config.ts';
import { cachedRead, ticketStateBlock, NOT_INCLUDED_HOLD, taskOwners, activeEpicPlans, readLimiter, QUEUED_RUN_HOLD, NO_DIFFICULTY_HOLD, type Queue, type Skipped } from './inventory.ts';
import { safeError, log } from './log.ts';
import { taskDifficulty, automationHold, ticketLabelRank, compareTicketPriority, acceptsDifficulty, type Hold, type Candidate } from './policy.ts';
import { readContext, readAll, backgroundRead, ReadContext, readPhase, waitFor, backgroundCheckpoint, independentOperation } from './read-context.ts';
import type { Runtime, RuntimeRun } from './runtime.ts';
import type { CycleOptions, fullLabel, PlanDispatch } from './scheduler.ts';
import { planTickets, type PlanTicket, type TicketLaunchBlock, type Decision, type Store, type Plan, type Job } from './store.ts';
import { relationsSchema, TicketNotFound, epicCatalog, type Tracker, type Ticket, type Epic } from './tracker.ts';

// The thresholds this start skips; automatic work skips none.
export const skips = (options: Pick<CycleOptions, 'manual' | 'overrideLimits'>) => new Set<OverridableLimit>(!options.manual ? [] : options.overrideLimits === true ? overridableLimits : options.overrideLimits || []);

// Temporary policy holds retain manual intent; a spent allowance, invalid requests and uncertain launches never retry.
const LIMIT_HOLDS = new Set(['label-limit', 'provider-disabled', 'provider-running', ...QUOTA_HOLDS.filter(reason => reason !== 'quota-exhausted'), 'waiting-for-idle', 'personal-provider-running', 'personal-provider-recently-active', 'gate-changed-before-dispatch', 'job-resumed-before-dispatch']);

export const limitHold = (reason: string) => LIMIT_HOLDS.has(reason);
// Why a plan ticket waits: the sentence people read, and its code. Always written together, so neither outlives the other.
export function setNote(ticket: PlanTicket, hold?: TicketLaunchBlock) {
  ticket.note = hold?.reason;
  ticket.noteHold = hold?.code && { code: hold.code, ...hold.slot ? { slot: hold.slot } : {} };
}
// The hold a start that did not launch leaves on its ticket.
export const decisionHold = (result: Decision): Hold => ({ code: isHoldCode(result.reason) ? result.reason : 'start-failed', reason: String(result.message ?? result.reason), ...typeof result.slot === 'string' ? { slot: result.slot } : {} });
export const queuedPlan = (store: Store, key: string) => store.plans('active').find(plan => plan.queued && plan.target?.key === key);

// Chains ------------------------------------------------------------------------------------------
// Reads tickets and tells whether they are finished, for configured projects and, through their columns, any other.
// `cached` serves display reads from the live projection; admission always reads fresh.
export function taskReader(c: Config, tracker: Tracker, { cached = false, ignoredDone }: { cached?: boolean; ignoredDone?: ReadonlySet<string> } = {}) {
  const tasks = new Map<string, Promise<Ticket>>(), columns = new Map<string, Promise<string[]>>(), projects = new Set<string>();
  const relationReads = new Map<string, Promise<z.infer<typeof relationsSchema>>>();
  const task = (id: string) => cachedRead(tasks, id, () => (cached ? tracker.task(id, undefined, true).then(task => tracker.eligibleTask(task)) : tracker.task(id)).then(task => { projects.add(task.projectId); return task; }));
  // The fresh path hands over the ticket it already read, so the relations read does not request it again.
  const relations = (id: string) => cachedRead(relationReads, id, () => (cached ? tracker.relations(id, false) : task(id).then(known => tracker.relations(id, true, true, known))).then(r => relationsSchema.parse(r)));
  const done = async (t: Ticket) => {
    if (ignoredDone?.has(t.id) || t.status === 'cancelled') return true;
    const p = c.projects.find(p => p.trackerProjectId === t.projectId);
    if (p) return p.doneStatuses.includes(t.status);
    if (!columns.has(t.projectId)) columns.set(t.projectId, tracker.columns(t.projectId).then(r => z.array(z.object({ slug: z.string(), isFinal: z.boolean() }).passthrough()).parse(r).filter(c => c.isFinal).map(c => c.slug)));
    return (await columns.get(t.projectId)!).includes(t.status);
  };
  const node = async (t: Ticket): Promise<PlanTicket> => {
    const p = c.projects.find(p => p.trackerProjectId === t.projectId), labels = t.labels ?? [];
    let difficulty: PlanTicket['difficulty'];
    try { difficulty = taskDifficulty(t); } catch { /* reported when it is its turn */ }
    const refusal = p ? ticketStateBlock(p, t) : NOT_INCLUDED_HOLD;
    return { id: t.id, key: p ? `${p.key}-${t.number}` : t.key ?? `#${t.number}`, title: t.title, projectId: t.projectId, status: t.status, priority: t.priority, createdAt: t.createdAt, difficulty, automationReady: t.automationReady, hold: automationHold(t) || undefined, launchBlock: refusal, labels: labels.map(label => label.name), labelRank: p ? ticketLabelRank(labels, p.priorityLabels) : undefined, runnable: !!p, blockedBy: [], done: await done(t), ...t.readiness ? { readiness: t.readiness } : {} };
  };
  return { task, relations, done, node, projects, get ids() { return tasks.keys(); } };
}
// Every unfinished ticket that must finish before `rootId` may start: its blockers, their blockers, a parent's blockers, and an umbrella's children.
// Several roots are walked as one graph: each root joins the result, and a root that blocks another is its blocker like any other.
export async function blockerTree(c: Config, tracker: Tracker, root: string): Promise<{ target: PlanTicket; tickets: PlanTicket[] }>;
export async function blockerTree(c: Config, tracker: Tracker, roots: string[], reader?: ReturnType<typeof taskReader>): Promise<{ tickets: PlanTicket[] }>;
export async function blockerTree(c: Config, tracker: Tracker, roots: string | string[], reader = taskReader(c, tracker)): Promise<{ target?: PlanTicket; tickets: PlanTicket[] }> {
  const nodes = new Map<string, PlanTicket>(), seen = new Set<string>();
  const ensure = async (id: string) => { if (!nodes.has(id)) nodes.set(id, await reader.node(await reader.task(id))); return nodes.get(id)!; };
  const require = async (attach: PlanTicket, id: string) => {
    if (await reader.done(await reader.task(id))) return;
    const b = await ensure(id);
    if (b.id !== attach.id && !attach.blockedBy.includes(b.id)) attach.blockedBy.push(b.id);
    await visit(b.id, b);
  };
  const visit = async (id: string, attach: PlanTicket) => {
    const key = `${id}:${attach.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    for (const r of await reader.relations(id)) {
      if (r.relationType === 'blocks' && r.targetTaskId === id) await require(attach, r.sourceTaskId);
      else if (r.relationType === 'subtask' && r.targetTaskId === id) await visit(r.sourceTaskId, attach); // a parent's blockers block its subtasks
      else if (r.relationType === 'subtask' && r.sourceTaskId === id && attach.id === id) { // an umbrella waits for its children; they do not wait for each other
        await require(attach, r.targetTaskId);
        if (attach.blockedBy.includes(r.targetTaskId)) attach.umbrella = true;
      }
    }
  };
  if (Array.isArray(roots)) {
    for (const id of roots) await visit(id, await ensure(id));
    return { tickets: [...nodes.values()] };
  }
  const target = await ensure(roots);
  await visit(roots, target);
  return { target, tickets: [...nodes.values()].filter(t => t.id !== roots) };
}
const byPlanPriority = (a: PlanTicket, b: PlanTicket) => compareTicketPriority(a, b) || a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key);
// Tickets of a chain that could start now: unfinished, not dismissed, unblocked, not already owned by an open run. The target waits for every other ticket.
export function chainReady(plan: Pick<Plan, 'target' | 'tickets' | 'dismissed'>, jobs: Job[]) {
  const owned = new Set(jobs.filter(j => !['complete', 'dismissed'].includes(j.state)).map(j => j.taskId));
  const dismissed = new Set(plan.dismissed);
  const settled = (t: PlanTicket) => t.done || dismissed.has(t.id);
  const byId = new Map(planTickets(plan).map(t => [t.id, t]));
  const free = (t: PlanTicket) => !settled(t) && !owned.has(t.id) && t.blockedBy.every(id => { const b = byId.get(id); return !b || settled(b); });
  return [...plan.tickets.filter(free), ...(plan.target && plan.tickets.every(settled) && free(plan.target) ? [plan.target] : [])].toSorted(byPlanPriority);
}
function planPreview(plan: Pick<Plan, 'target' | 'tickets' | 'dismissed'>, wouldStart: string[]) {
  const dismissed = new Set(plan.dismissed);
  const wouldWait = planTickets(plan).filter(ticket => !ticket.done && !dismissed.has(ticket.id) && !wouldStart.includes(ticket.key)).map(ticket => ticket.key);
  return { wouldStart, wouldWait };
}

// Epics --------------------------------------------------------------------------------------------
// An Epic's unfinished members and everything they wait for. A cancelled ticket counts as finished, so it cannot stall the group.
async function epicTree(c: Config, tracker: Tracker, epicId: string, cached = false, fresh = false) {
  if (!tracker.epicTickets) throw new TicketNotFound(`${tracker.name} has no Epics`);
  const { tickets: members, restrictedCount } = await tracker.epicTickets(epicId, fresh);
  const reader = taskReader(c, tracker, { cached }), memberIds = new Set(members.map(member => member.id));
  const open = (await readAll(members.map(async member => await reader.done(member) ? [] : [member.id]))).flat();
  const { tickets } = await blockerTree(c, tracker, open, reader);
  return { tickets: tickets.map(ticket => memberIds.has(ticket.id) ? ticket : { ...ticket, outside: true }), restrictedCount, memberIds };
}
const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
// The one answer to whether an Epic may start, for the start path and for status.epics. Overrides never waive it.
function epicStartBlock(c: Config, epic: Pick<Epic, 'title' | 'archived'>, tickets: PlanTicket[], restrictedCount: number, running: boolean) {
  if (epic.archived) return { reason: 'epic-archived', message: `Epic ${epic.title} is archived.` };
  if (running) return { reason: 'epic-already-running', message: `Epic ${epic.title} is already running.` };
  const open = tickets.filter(ticket => !ticket.done);
  const excluded = open.filter(ticket => !ticket.runnable).map(ticket => ({ key: ticket.key, project: c.projects.find(project => project.trackerProjectId === ticket.projectId)?.name ?? ticket.key.match(/^([A-Z0-9]+)-\d+$/)?.[1] ?? ticket.projectId }));
  // A held umbrella's work runs through its children, so only its own ticket waits. Launches still refuse it.
  const held = open.filter(ticket => ticket.runnable && ticket.hold && !ticket.umbrella);
  if (excluded.length || restrictedCount || held.length) return {
    reason: excluded.length ? 'epic-project-not-included' : restrictedCount ? 'epic-restricted-tickets' : 'epic-tickets-not-ready', tickets: excluded, restrictedCount,
    message: [
      excluded.length ? `Epic ${epic.title} has unfinished tickets in projects Forge does not run: ${excluded.map(ticket => `${ticket.key} (${ticket.project})`).join(', ')}.` : '',
      restrictedCount ? `Epic ${epic.title} has ${plural(restrictedCount, 'ticket')} in projects Forge cannot read.` : '',
      held.length ? `Epic ${epic.title} has tickets Forge will not start: ${held.map(ticket => `${ticket.key} (${ticket.hold})`).join(', ')}.` : '',
    ].filter(Boolean).join(' '),
  };
  if (!open.length) return { reason: 'epic-no-unfinished', message: `Epic ${epic.title} has no unfinished tickets.` };
  return null;
}

// One reading of a plan's tickets: its Epic's members and what they wait for, then every other ticket it lists.
// While the feed is synchronized it reads the live projection; final dispatch validation re-reads fresh before any launch.
type PlanReading = { epic?: Awaited<ReturnType<typeof epicTree>>; epicError?: string; tickets: Map<string, Pick<PlanTicket, 'status' | 'difficulty' | 'hold' | 'done' | 'launchBlock' | 'runnable'> | Pick<PlanTicket, 'note' | 'noteHold'>> };
async function readPlan(c: Config, tracker: Tracker, plan: Plan, cached: boolean): Promise<PlanReading> {
  const reading: PlanReading = { tickets: new Map() };
  if (plan.epic) try { reading.epic = await backgroundRead(() => epicTree(c, tracker, plan.epic!.id, cached)); } catch (error) {
    if (readContext()?.controller.signal.aborted) throw error;
    reading.epicError = safeError(error);
    log('epic-read-failed', { planId: plan.id, message: reading.epicError });
  }
  const refreshed = new Set(reading.epic?.tickets.map(ticket => ticket.id)), reader = taskReader(c, tracker, { cached }), limit = readLimiter();
  await readAll(planTickets(plan).filter(t => !refreshed.has(t.id)).map(t => limit(async () => {
    try { const { status, difficulty, hold, done, launchBlock, runnable } = await backgroundRead(async () => reader.node(await reader.task(t.id))); reading.tickets.set(t.id, { status, difficulty, hold, done, launchBlock, runnable }); }
    catch (error) { const note = {} as PlanTicket; setNote(note, { code: 'ticket-unreadable', reason: safeError(error) }); reading.tickets.set(t.id, note); }
  })));
  return reading;
}
// Both provider lanes advance the same plans. While the feed is synchronized they share one reading per plan until a
// Kanvil change, a reconnect or a project configuration change, so a pass woken by T3 or the Store reads nothing.
// A failed reading is not kept.
const planReadings = new WeakMap<Tracker, Map<string, { key: string; pending: Promise<PlanReading> }>>();
function sharedPlanReading(c: Config, tracker: Tracker, plan: Plan) {
  if (!tracker.synchronized) return readPlan(c, tracker, plan, false);
  const readings = planReadings.get(tracker) ?? new Map<string, { key: string; pending: Promise<PlanReading> }>(), key = `${tracker.readingKey}:${JSON.stringify(c.projects)}`;
  planReadings.set(tracker, readings);
  let entry = readings.get(plan.id);
  if (entry?.key !== key) {
    const pending = new ReadContext().run(() => readPlan(c, tracker, plan, true));
    const current = entry = { key, pending };
    readings.set(plan.id, current);
    const drop = () => { if (readings.get(plan.id) === current) readings.delete(plan.id); };
    void pending.then(reading => { if (reading.epicError || [...reading.tickets.values()].some(ticket => 'note' in ticket)) drop(); }, drop);
  }
  const pending = entry.pending;
  return readPhase('plan.read', signal => waitFor(pending, signal));
}
// Members may have joined or left since the last pass. Returns the tickets the reading refreshed, or nothing when it failed.
function applyEpicReading(store: Store, plan: Plan, reading: PlanReading) {
  const epic = plan.epic!, withoutError = (ticket: PlanTicket) => ticket.note === epic.error ? { ...ticket, note: undefined, noteHold: undefined } : ticket;
  if (!reading.epic) { epic.error = reading.epicError; return; }
  const { tickets, restrictedCount, memberIds } = reading.epic;
  const fresh = new Map(tickets.map(ticket => [ticket.id, ticket])), listed = new Set(plan.tickets.map(ticket => ticket.id));
  let ran: ReturnType<Store['planTaskIds']> | undefined;
  plan.tickets = [
    ...plan.tickets.flatMap(ticket => {
      const next = fresh.get(ticket.id);
      return next ? [withoutError({ ...structuredClone(next), note: ticket.note, noteHold: ticket.noteHold })] : memberIds.has(ticket.id) || (ran ??= store.planTaskIds(plan.createdAt)).has(ticket.id) ? [withoutError(ticket)] : [];
    }),
    ...tickets.filter(ticket => !listed.has(ticket.id)).map(ticket => structuredClone(ticket)),
  ];
  epic.restrictedCount = restrictedCount; delete epic.error;
  return new Set(fresh.keys());
}
// Runs with the Up next inventory rather than on every status write. A failed read keeps the last list.
export async function refreshEpics(c: Config, store: Store, tracker: Tracker) {
  try {
    const { catalog, rows } = await backgroundRead(async () => {
      const limit = readLimiter(), catalog = await epicCatalog(tracker);
      const rows = await readAll(catalog.filter(epic => !epic.archived).map(epic => limit(async () => {
        const { tickets, restrictedCount, memberIds } = await epicTree(c, tracker, epic.id, true);
        return { memberIds: [...memberIds].sort(), row: { id: epic.id, title: epic.title, restrictedCount, tickets } };
      })));
      return { catalog, rows };
    });
    const plans = activeEpicPlans(store);
    const members = new Set([...rows.flatMap(row => row.memberIds), ...plans.flatMap(plan => plan.tickets.map(t => t.id))]);
    const jobs = members.size ? store.activeJobs().filter(j => j.taskId && members.has(j.taskId)).map(j => [j.id, j.taskId, j.state]) : [];
    // Catalog metadata (including any version fields) and finished members need not appear in the queue.
    const fingerprint = createHash('sha256').update(JSON.stringify([catalog, rows, plans, jobs])).digest('hex');
    if (fingerprint !== store.get('epicDetailsFingerprint')) {
      const epics = JSON.stringify(rows.map(r => r.row).filter(row => row.tickets.length || row.restrictedCount));
      const revision = Number(store.get('epicDetailsRevision') ?? 0) + 1;
      store.setMany({ epics, epicsError: '', epicDetailsFingerprint: fingerprint, epicDetailsRevision: String(revision) });
    } else if (store.get('epicsError')) store.set('epicsError', '');
  } catch (error) {
    if (readContext()?.controller.signal.aborted) throw error;
    const message = safeError(error);
    log('epics-read-failed', { message });
    if (JSON.parse(store.get('epicsError') || 'null')?.message !== message) store.set('epicsError', JSON.stringify({ at: new Date().toISOString(), message, problems: [{ title: "Couldn't read Kanvil Epics", cause: message, subjects: [], raw: [] }] }));
  }
}
// The stored reading, judged against the current configuration and plans so a start and its status cannot disagree.
export function epicRows(c: Config, store: Store) {
  const rows = JSON.parse(store.get('epics') || '[]') as { id: string; title: string; restrictedCount: number; tickets: PlanTicket[] }[], active = activeEpicPlans(store);
  return rows.map(row => {
    const tickets = row.tickets.map(ticket => ({ ...ticket, runnable: c.projects.some(project => project.trackerProjectId === ticket.projectId) }));
    const plan = active.find(plan => plan.epic!.id === row.id);
    return { ...row, tickets, planId: plan?.id ?? null, startBlock: epicStartBlock(c, { title: row.title, archived: false }, tickets, row.restrictedCount, !!plan) };
  });
}

// The limits an active plan overrides, changed after it started. Every later launch of the plan reads them.
export function setPlanOverrides(store: Store, id: string, overrideLimits: OverrideLimits = []) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That chain is not active');
  plan.overrideLimits = [...skips({ manual: true, overrideLimits })]; store.savePlan(plan);
  return { ok: true, planId: id, overrideLimits: plan.overrideLimits };
}
// The provider or model an active queued run, chain or Epic runs on, changed after it started.
// A named model preset carries its own provider; otherwise model is "auto" with an optional provider filter.
export function setPlanProvider(c: Config, store: Store, id: string, choice: { provider?: DispatchProvider; model?: string } = {}) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That plan is not active');
  const model = choice.model ?? 'auto';
  if (model !== 'auto') {
    if (choice.provider) throw new Error('A provider choice requires automatic model selection');
    if (!c.models.some(preset => preset.id === model)) throw new Error('Unknown model; select a configured model');
  }
  const provider = model === 'auto' ? choice.provider : undefined;
  const changed = plan.model !== model || plan.provider !== provider;
  plan.model = model;
  if (provider) plan.provider = provider;
  else delete plan.provider;
  if (changed) for (const ticket of planTickets(plan)) if (!ticket.done && !plan.dismissed?.includes(ticket.id) && !ticket.launchBlock) setNote(ticket);
  store.savePlan(plan);
  return { ok: true, planId: id, model: plan.model, ...(plan.provider ? { provider: plan.provider } : {}) };
}
// The order active plans get free slots in. IDs that are no longer active are dropped and active plans left out keep
// their place after the named ones, so an order sent just as a plan finishes or starts still applies.
export function orderPlans(store: Store, ids: string[]) {
  const active = store.plans('active').map(plan => plan.id), named = [...new Set(ids)].filter(id => active.includes(id));
  const order = [...named, ...active.filter(id => !named.includes(id))];
  store.set('planOrder', JSON.stringify(order));
  return { ok: true, order };
}
export function cancelPlan(store: Store, id: string) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That chain is not active');
  plan.state = 'cancelled'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan);
  return { ok: true, planId: id };
}
// Dismiss one unfinished ticket from an active plan so the plan skips it and stops waiting on it. Kanvil is unchanged.
export function dismissPlanTicket(store: Store, id: string, taskId: string) {
  const plan = store.plan(id);
  if (!plan || plan.state !== 'active') throw new Error('That plan is not active');
  const all = planTickets(plan), ticket = all.find(t => t.id === taskId);
  if (!ticket) throw new Error('That ticket is not in this plan');
  if (ticket.done) return { ok: true, planId: id, taskId, dismissed: plan.dismissed ?? [], state: plan.state };
  if (store.activeJobs().some(job => job.taskId === taskId)) throw new Error(`${ticket.key} has an open Forge run; stop or settle it first`);
  const dismissed = [...new Set([...(plan.dismissed ?? []), taskId])];
  plan.dismissed = dismissed;
  setNote(ticket);
  if (plan.queued && plan.target?.id === taskId) {
    plan.state = 'cancelled'; plan.finishedAt = new Date().toISOString();
  } else if (all.every(t => t.done || dismissed.includes(t.id)) && !plan.epic?.error && !plan.epic?.restrictedCount) {
    plan.state = 'done'; plan.finishedAt = new Date().toISOString();
  }
  store.savePlan(plan);
  return { ok: true, planId: id, taskId, dismissed, state: plan.state };
}

// A chain can start a ticket through the same admission path that created the chain.
// Bind that path once so plans never load the scheduler at runtime.
export function createPlanRunner({ cycle, dispatchOne, dispatchModels, busyProviders, dispatchPreview }: PlanDispatch) {
  // A blocked manual ticket: describe its chain, run the first runnable blocker, or start the whole chain.
  // A plan's own launch never starts another chain, so only an owner's or agent's start may queue behind covered blockers.
  async function chainResponse(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, queue: Pick<Queue, 'skipped'>, skip: Set<OverridableLimit>, decision: (reason: string, extra?: Record<string, unknown>) => Decision, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>, fromPlan = false): Promise<Decision | undefined> {
    const ticketKey = options.ticket!.trim().toUpperCase();
    const blocked = queue.skipped.find(s => s.key === ticketKey && s.id && (s.code === 'blocked' || s.code === 'umbrella'));
    if (!blocked?.id) return undefined;
    const tree = await blockerTree(c, tracker, blocked.id);
    const count = tree.tickets.length;
    // Every ticket ahead already runs or waits in an active plan: there is nothing to choose, so the ticket queues behind them.
    const jobs = store.activeJobs(), owners = taskOwners(jobs), plans = store.plans('active');
    const planned = (id: string) => plans.some(plan => !plan.dismissed?.includes(id) && planTickets(plan).some(t => t.id === id));
    const behind = !options.chain && !fromPlan && count > 0 && !planned(tree.target.id) && tree.tickets.every(t => owners.has(t.id) || planned(t.id));
    if (behind) options = { ...options, chain: 'all' };
    if (!options.chain) return decision('blocked-ticket-plan-required', { ticket: ticketKey, tree, ...(options.dryRun && planPreview(tree, [])), message: `${ticketKey} waits on ${plural(count, 'unfinished ticket')}. Run the first one that can start, or the whole chain and then ${ticketKey}.` });
    const run = (opts: CycleOptions): Promise<Decision> => opts.model && opts.model !== 'auto' ? dispatchOne(c, store, opts, undefined, { runtime, tracker, currentConfig, decide }) : cycle(c, store, opts, { runtime, tracker, currentConfig, decide });
    if (options.chain === 'first') {
      const pick = chainReady(tree, jobs).find(t => t.runnable && t.id !== tree.target.id);
      if (!pick) return decision('chain-nothing-runnable', { ticket: ticketKey, tree, ...(options.dryRun && planPreview(tree, [])), message: `Nothing in the chain to ${ticketKey} can start right now.` });
      const result = await run({ ...options, chain: undefined, ticket: pick.key });
      return { ...result, ...(options.dryRun && planPreview(tree, result.reason === 'would-dispatch' ? [pick.key] : [])), chain: { target: ticketKey, picked: pick.key } };
    }
    const { plan, dispatches, started, preview } = await beginPlan(c, store, runtime, tracker, instances, threads, options, skip, tree, currentConfig, decide);
    const queuedBehind = behind && `${ticketKey} queued behind ${tree.tickets.map(t => t.key).join(', ')}.`;
    if (preview) return decision('would-dispatch', { ticket: ticketKey, ...preview, dispatches, message: queuedBehind || `Would start a chain to ${ticketKey} with ${plural(count, 'ticket')} ahead.` });
    return decision('plan-started', { ticket: ticketKey, planId: plan.id, plan: store.plan(plan.id), dispatches, message: queuedBehind || `Chain to ${ticketKey} started: ${started} of ${count} ticket${count === 1 ? '' : 's'} running now, the rest as they unblock.` });
  }
  // Durable before its first launch, and saved before the first await so a caller's checks stay atomic with it.
  async function beginPlan(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, skip: Set<OverridableLimit>, contents: Pick<Plan, 'target' | 'epic' | 'tickets' | 'queued'>, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>) {
    const plan: Plan = { requestId: options.requestId, id: randomUUID(), createdAt: new Date().toISOString(), ...contents, model: options.model ?? 'auto', ...(options.provider ? { provider: options.provider } : {}), ...(options.agent ? { agent: true as const } : {}), overrideLimits: [...skip], state: 'active' };
    if (options.dryRun) {
      const dispatches = await dispatchPlan(c, store, runtime, tracker, instances, threads, plan, { dryRun: true, currentConfig, decide });
      const wouldStart = dispatches.flatMap(result => result.reason === 'would-dispatch' && typeof result.ticket === 'string' ? [result.ticket] : []);
      return { plan, dispatches, started: wouldStart.length, preview: planPreview(plan, wouldStart) };
    }
    const context = readContext();
    if (context) context.own({ planId: plan.id }, () => store.savePlan(plan));
    else store.savePlan(plan);
    const dispatches = contents.queued ? [] : await runPlans(c, store, runtime, tracker, instances, threads, plan.id, undefined, currentConfig, decide);
    return { plan, dispatches, started: dispatches.filter(d => d.reason === 'dispatched').length };
  }

  // Reads run before the verdict, and the verdict and the saved plan share a synchronous step, so simultaneous starts make one plan.
  async function startEpic(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], options: CycleOptions, skip: Set<OverridableLimit>, decision: (reason: string, extra?: Record<string, unknown>) => Decision, currentConfig?: () => Config, decide?: ReturnType<Store['decisionRecorder']>): Promise<Decision> {
    if (options.model && options.model !== 'auto' && !c.models.some(model => model.id === options.model)) throw new Error('Unknown model; select a configured model');
    // A start acts on fresh readings, never on the client's cached ones.
    const epic = (await epicCatalog(tracker, true)).find(epic => epic.id === options.epic);
    if (!epic) return decision('epic-not-found', { epic: options.epic, message: 'Kanvil has no such Epic in the configured workspaces.' });
    const { tickets, restrictedCount } = await epicTree(c, tracker, epic.id, false, true);
    const block = epicStartBlock(c, epic, tickets, restrictedCount, activeEpicPlans(store).some(plan => plan.epic!.id === epic.id));
    if (block) return decision(block.reason, { epic: epic.id, ...block, ...(options.dryRun && planPreview({ tickets }, [])) });
    const { plan, dispatches, started, preview } = await beginPlan(c, store, runtime, tracker, instances, threads, options, skip, { epic: { id: epic.id, title: epic.title, restrictedCount }, tickets }, currentConfig, decide);
    if (preview) return decision('would-dispatch', { kind: 'epic', epic: epic.id, tickets, ...preview, dispatches, message: `Epic ${epic.title} would start with ${plural(tickets.length, 'ticket')}.` });
    return decision('plan-started', { epic: epic.id, planId: plan.id, plan: store.plan(plan.id), dispatches, message: `Epic ${epic.title} started: ${started} of ${plural(tickets.length, 'ticket')} running now, the rest as they unblock.` });
  }

  // Advance every active chain: refresh ticket states, finish chains whose tickets are all done, start what can start within the run limits.
  async function runPlans(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], only?: string, providerDriver?: string, currentConfig?: () => Config, decide = store.decisionRecorder({ workKind: 'chains', providerDriver })): Promise<Decision[]> {
    const results: Decision[] = [], active = store.plans('active');
    if (!only) for (const id of planReadings.get(tracker)?.keys() ?? []) if (!active.some(p => p.id === id)) planReadings.get(tracker)!.delete(id);
    for (const original of active.filter(p => !only || p.id === only)) {
      await backgroundCheckpoint();
      const plan = store.plan(original.id)!;
      if (plan.state !== 'active') continue;
      // The owner can change the plan's overrides, provider or dismissed tickets while this pass waits on reads and launches. Each
      // launch and each save takes them from the stored plan first, so the pass never uses or writes back stale ones.
      const stored = () => {
        const now = store.plan(plan.id);
        if (now) {
          plan.overrideLimits = now.overrideLimits;
          plan.dismissed = now.dismissed;
          plan.model = now.model;
          if (now.provider) plan.provider = now.provider;
          else delete plan.provider;
        }
        return now;
      };
      const reading = await sharedPlanReading(c, tracker, plan);
      const before = new Map(planTickets(plan).map(({ id, launchBlock, note, noteHold }) => [id, { launchBlock, note, noteHold }]));
      const touched = new Set<string>();
      const note = (ticket: PlanTicket, hold?: TicketLaunchBlock) => { touched.add(ticket.id); setNote(ticket, hold); };
      const refreshed = plan.epic ? applyEpicReading(store, plan, reading) : undefined;
      const all = planTickets(plan);
      if (stored()?.state !== 'active') continue;
      const dismissed = new Set(plan.dismissed);
      for (const t of all) {
        if (!refreshed?.has(t.id) && reading.tickets.has(t.id)) Object.assign(t, reading.tickets.get(t.id));
        const previous = before.get(t.id)?.launchBlock;
        if (previous?.conflict === 'artifacts') t.launchBlock ??= previous;
        if (t.done || dismissed.has(t.id)) setNote(t);
      }
      // An Epic also waits for a good read of its members and for any tickets hidden from Forge.
      if (all.every(t => t.done || dismissed.has(t.id)) && !plan.epic?.error && !plan.epic?.restrictedCount) { plan.state = 'done'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan); continue; }
      results.push(...await dispatchPlan(c, store, runtime, tracker, instances, threads, plan, { stored, note, continuation: !only, providerDriver, currentConfig, decide }));
      const latest = stored();
      if (latest?.state !== 'active') continue;
      // Another lane can finish during either the tracker read or dispatch. Take its changes
      // without restoring old holds that this pass's tracker reading cleared.
      const byId = new Map(all.map(t => [t.id, t]));
      for (const saved of planTickets(latest)) {
        const ticket = byId.get(saved.id), prior = before.get(saved.id);
        if (!ticket || touched.has(saved.id)) continue;
        if (!isDeepStrictEqual(saved.launchBlock, prior?.launchBlock)) ticket.launchBlock = saved.launchBlock;
        if (saved.note !== prior?.note || !isDeepStrictEqual(saved.noteHold, prior?.noteHold)) {
          ticket.note = saved.note;
          ticket.noteHold = saved.noteHold;
        }
      }
      const latestDismissed = new Set(plan.dismissed);
      if (plan.epic?.error) for (const t of plan.tickets) if (!t.done && !latestDismissed.has(t.id)) setNote(t, { code: 'epic-unreadable', reason: plan.epic.error });
      for (const t of all) if (t.done || latestDismissed.has(t.id)) setNote(t);
      store.savePlan(plan);
    }
    return results;
  }
  // Preview uses the same admission gates as a real plan, with occupancy held only in memory.
  async function dispatchPlan(c: Config, store: Store, runtime: Runtime, tracker: Tracker, instances: Map<string, string>, threads: readonly RuntimeRun[], plan: Plan, {
    dryRun = false, stored = () => plan, note = setNote, continuation = false, providerDriver, currentConfig, decide,
  }: { dryRun?: boolean; stored?: () => Plan | undefined; note?: typeof setNote; continuation?: boolean; providerDriver?: string; currentConfig?: () => Config; decide?: ReturnType<Store['decisionRecorder']> }) {
    const results: Decision[] = [];
    const pending: Promise<void>[] = [], planned = new Map<string, number>();
    const jobs = store.jobSummaries('capacity');
    const preview = dryRun ? { epic: !!plan.epic, jobs: [] as Parameters<typeof fullLabel>[1] } : undefined;
    // Another queued run launches its own ticket; this plan waits for it like for any open run.
    const queuedElsewhere = new Set(store.plans('active').filter(other => other.queued && other.id !== plan.id).map(other => other.target!.id));
    for (const t of chainReady(plan, jobs)) {
      if (preview) readContext()?.check();
      if (stored()?.state !== 'active') break;
      if (plan.dismissed?.includes(t.id)) continue;
      if (queuedElsewhere.has(t.id)) { note(t, QUEUED_RUN_HOLD); continue; }
      if (t.launchBlock && !t.launchBlock.conflict) { note(t, t.launchBlock); continue; }
      if (!c.queue.enabled) { note(t, { code: 'queue-held', reason: 'Queued runs are held' }); continue; }
      if (providerDriver && plan.provider && providerDriver !== plan.provider) continue;
      if (!t.runnable) { note(t, NOT_INCLUDED_HOLD); continue; }
      const candidates = dispatchModels(c, instances, plan);
      const compatible = plan.model === 'auto' ? candidates.filter(model => acceptsDifficulty(model, t as Candidate)) : candidates;
      const presets = providerDriver ? compatible.filter(model => instances.get(model.model.instanceId) === providerDriver) : compatible;
      if (!presets.length && compatible.length) continue;
      if (!presets.length) {
        note(t, !t.difficulty ? NO_DIFFICULTY_HOLD : plan.model === 'auto' ? { code: 'no-model-for-difficulty', reason: 'No automatic model accepts this difficulty' }
          : { code: 'model-not-configured', reason: 'The chosen model is no longer configured' }); continue;
      }
      const busy = busyProviders(jobs, threads, instances, c.monitoringTimeoutMinutes, c.concurrency, planned, { manual: true, overrideLimits: plan.overrideLimits });
      const available = presets.filter(preset => !busy.has(instances.get(preset.model.instanceId) ?? 'claudeAgent'));
      if (!available.length) {
        const driver = instances.get(presets[0].model.instanceId) ?? 'claudeAgent';
        const slot = providerDisplayName(driver);
        note(t, { code: 'slot-busy', slot, reason: `Waiting for a free ${slot} slot` });
        continue;
      }
      if (store.isLocked(`ticket:${t.id}`)) continue;
      for (const driver of new Set(available.map(preset => instances.get(preset.model.instanceId) ?? 'claudeAgent'))) planned.set(driver, (planned.get(driver) ?? 0) + 1);
      const attempt = () => store.exclusive([`ticket:${t.id}`], async () => {
        try {
          for (const preset of available) {
            if (stored()?.state !== 'active' || plan.dismissed?.includes(t.id)) break;
            if (plan.model !== 'auto' ? preset.id !== plan.model : plan.provider && instances.get(preset.model.instanceId) !== plan.provider) continue;
            const result = await dispatchOne(c, store, { manual: true, continuation, dryRun, agent: plan.agent, ticket: t.key, auto: plan.model === 'auto', model: preset.id, provider: plan.provider, overrideLimits: plan.overrideLimits }, undefined, { runtime, tracker, currentConfig, decide }, dryRun ? undefined : plan.id, preview);
            results.push(preview ? dispatchPreview(result, t.key) : result);
            if (preview && result.reason === 'would-dispatch') break;
            const skipped = result.skipped as Skipped[] | undefined;
            const refusal = skipped?.find(s => s.id === t.id && !s.blockedBy?.length);
            t.launchBlock = refusal && { code: refusal.code, reason: refusal.reason, conflict: refusal.conflict, evidence: refusal.evidence };
            note(t, result.reason === 'dispatched' || result.reason === 'plan-provider-changed-before-dispatch' ? undefined : skipped?.[0] ?? decisionHold(result));
            if (plan.queued && result.reason === 'dispatched' && stored()?.state === 'active') { plan.state = 'done'; plan.finishedAt = new Date().toISOString(); store.savePlan(plan); }
            if (!limitHold(result.reason) && !['provider-auth-expired', 'quota-exhausted', 'codex-quota-exhausted'].includes(result.reason)) break;
          }
        } catch (error) { const message = safeError(error); note(t, { code: 'start-failed', reason: message }); results.push({ reason: 'error', at: new Date().toISOString(), ticket: t.key, message }); }
      });
      if (preview) await attempt();
      else pending.push(independentOperation(attempt));
    }
    await readAll(pending);
    return results;
  }

  return { chainResponse, beginPlan, startEpic, runPlans };
}
