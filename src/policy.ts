import { DIFFICULTIES, optionValues, PRIORITIES, type HoldCode } from '../web/lib/format.js';
import type { Ticket } from './tracker.ts';
import { z } from 'zod';
import type { RuntimeRun } from './runtime.ts';
import type { Config, ModelPreset } from './config.ts';

/** Runs reachable from `rootId` through subagent lineage, transitively. Lineage cycles cannot repeat or include the root. */
export function subagentDescendants(threads: readonly RuntimeRun[], rootId: string): RuntimeRun[] {
  const found = new Map<string, RuntimeRun>(), queue = [rootId];
  for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
    for (const t of threads) {
      if (t.subagentOf !== id || t.id === rootId || found.has(t.id)) continue;
      found.set(t.id, t); queue.push(t.id);
    }
  }
  return [...found.values()];
}
export function reserveAt(start: number, resetMs: number, durationMs: number, now: number): number {
  return start * Math.max(0, Math.min(1, (resetMs - now) / durationMs));
}
const windowSchema = z.object({
  usedPercent: z.number().min(0).max(100), windowDurationMins: z.number().positive(),
  resetsAt: z.iso.datetime({ offset: true }).optional(),
});
/** The one reading of a provider quota window: its validity, its reset, and the allowance it must keep. */
export function evaluateQuotaWindow(rawWindow: unknown, { name, expectedMinutes, reservePercent, minRemainingPercent, now }: { name: string; expectedMinutes?: number; reservePercent: number; minRemainingPercent: number; now: number }) {
  const w = windowSchema.parse(rawWindow), durationMs = w.windowDurationMins * 60_000;
  // An explicitly unused, inactive window has no reset until its first request.
  // Protect its full starting reserve. Never infer zero from a missing window.
  const resetsAt = w.resetsAt ?? (w.usedPercent === 0 ? new Date(now + durationMs).toISOString() : ''), reset = Date.parse(resetsAt);
  if (!Number.isFinite(reset) || (expectedMinutes !== undefined && w.windowDurationMins !== expectedMinutes) || reset <= now || reset > now + durationMs + 60_000) throw new Error(`Invalid or expired ${name} quota window; refresh required`);
  return { remaining: 100 - w.usedPercent, reserved: Math.max(reserveAt(reservePercent, reset, durationMs, now), minRemainingPercent), resetsAt };
}
export function providerQuotaSnapshot(checkedAt: string, windows: { id: string; usedPercent: number; resetsAt?: string; windowDurationMins?: number }[]) {
  const pick = (id: string) => {
    const found = windows.filter(w => w.id === id);
    if (found.length > 1) throw new Error(`Claude ${id} quota window is ambiguous; refresh required`);
    return found[0];
  };
  return { entries: [{ provider: 'claude', updatedAt: checkedAt, primary: pick('five_hour'), secondary: pick('seven_day') }] };
}
export function quotaDecision(raw: unknown, c: { maxAgeSeconds: number; claude: Pick<Config['quota']['claude'], 'fiveHour' | 'weekly'> }, now = Date.now(), ignoreWeeklyReserve = false) {
  const snapshot = z.object({ entries: z.array(z.object({ provider: z.string() }).passthrough()) }).parse(raw);
  const entries = snapshot.entries.filter(e => e.provider === 'claude');
  if (entries.length !== 1) throw new Error('Expected exactly one Claude quota account');
  const entry = z.object({ updatedAt: z.iso.datetime({ offset: true }), primary: z.unknown().optional(), secondary: z.unknown() }).parse(entries[0]);
  const age = now - Date.parse(entry.updatedAt);
  if (age < -60_000 || age > c.maxAgeSeconds * 1000) throw new Error('Claude quota snapshot is stale or future-dated');
  const read = (name: 'fiveHour' | 'weekly', window: unknown, expectedMinutes: number, rule: typeof c.claude.weekly) => ({ name, ...evaluateQuotaWindow(window, { ...rule, name: `Claude ${name}`, expectedMinutes, now }) });
  const windows = [
    // Some subscriptions report only weekly limits. An absent five-hour limit adds no constraint.
    ...entry.primary !== undefined ? [read('fiveHour', entry.primary, 300, c.claude.fiveHour)] : [],
    read('weekly', entry.secondary, 10080, ignoreWeeklyReserve ? { reservePercent: 0, minRemainingPercent: 0 } : c.claude.weekly),
  ];
  return { allowed: windows.every(w => (ignoreWeeklyReserve && w.name === 'weekly') || w.remaining > w.reserved), capturedAt: entry.updatedAt, windows, weeklyReserveApplied: !ignoreWeeklyReserve };
}
const priorities = optionValues(PRIORITIES);
const difficulties = optionValues(DIFFICULTIES);
export type Difficulty = typeof difficulties[number];
export function ticketDifficulty(labels: { name: string }[]): Difficulty | undefined {
  const found = [...new Set(labels.map(l => l.name).filter((s): s is Difficulty => (difficulties as string[]).includes(s)))];
  if (found.length > 1) throw new Error('Conflicting difficulty labels');
  return found[0];
}
// Branch prefix from the ticket's kind label, in conventional-commit terms so release tooling can read it.
const BRANCH_KINDS: Record<string, string> = { bug: 'fix', sec: 'fix', feat: 'feat', ux: 'feat', perf: 'perf', test: 'test', ci: 'ci', docs: 'docs', chore: 'chore' };
export function branchKind(labels: { name: string }[]): string {
  return labels.map(l => BRANCH_KINDS[l.name]).find(Boolean) ?? 'chore';
}
// Index of the first tier holding any of the ticket's labels; unranked tickets have no rank.
export function ticketLabelRank(labels: { name: string }[], priorityLabels: string[][]): number | undefined {
  const rank = priorityLabels.findIndex(tier => tier.some(name => labels.some(label => label.name === name)));
  return rank < 0 ? undefined : rank;
}
export interface Candidate { id: string; projectId: string; key: string; priority: string; createdAt: string; difficulty?: Difficulty; automationReady?: boolean; labelRank?: number; title?: string; paths?: string[]; labels?: { name: string }[]; epicId?: string | null }

// Accept a bare filename or a repository-relative path, including Markdown and line references.
// Match from a token boundary so URLs, absolute paths, globs and parent traversals cannot yield suffixes.
const sourcePath = /(?:^|[\s`'"(<\[])(?:\.\/)?((?:[\w@.-]+\/)*[\w.-]+\.(?:swift|m?[jt]sx?|cjs|cts|yml|yaml|jsonc?|toml|rs|go|py|rb|sh|java|kt|kts|c|cc|cpp|h|hpp|m|mm|css|scss|html|vue|svelte|sql|xml|plist|xcodeproj|pbxproj))(?=$|[\s`'")>\],:;#]|\.(?:\s|$))/gim;
export function sourcePaths(ticket: Pick<Ticket, 'title' | 'description' | 'acceptanceCriteria'>) {
  const paths = new Set<string>();
  for (const field of [ticket.title, ticket.description, ticket.acceptanceCriteria]) {
    if (typeof field !== 'string') continue;
    for (const [, path] of field.matchAll(sourcePath)) if (!path.split('/').includes('..')) paths.add(path);
  }
  return [...paths].sort();
}
export type TicketPriority = Pick<Candidate, 'priority' | 'labelRank'>;
export function compareTicketPriority(a: TicketPriority, b: TicketPriority): number {
  const aRank = a.labelRank ?? Infinity, bRank = b.labelRank ?? Infinity;
  if (aRank !== bRank) return aRank < bRank ? -1 : 1;
  return priorities.findIndex(p => p === a.priority) - priorities.findIndex(p => p === b.priority);
}
// Both ticket and model selection must visit the same label-rank / urgency tiers.
function* ticketTiers(candidates: Candidate[]) {
  const ordered = candidates.filter(t => priorities.some(p => p === t.priority)).toSorted(compareTicketPriority);
  let tier: Candidate[] = [];
  for (const candidate of ordered) {
    if (tier.length && compareTicketPriority(tier[0], candidate) !== 0) { yield tier; tier = []; }
    tier.push(candidate);
  }
  if (tier.length) yield tier;
}
function* selectionOrder(candidates: Candidate[], lastProject: string | null, rotation: string[]) {
  const configured = new Set(rotation);
  // Named tickets can fall outside the rotation. Their tie order follows first appearance in the remaining pool.
  const outside = candidates.some(t => !configured.has(t.projectId)) ? new Set(candidates) : undefined;
  const fixed = [...configured];
  for (const tier of ticketTiers(candidates)) {
    const groups = Map.groupBy(tier, t => t.projectId);
    for (const group of groups.values()) {
      group.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.key.localeCompare(b.key)).reverse();
    }
    while (groups.size) {
      const ids = outside ? [...new Set([...fixed, ...Array.from(outside, t => t.projectId)])] : fixed;
      const start = ids.indexOf(lastProject ?? '') + 1;
      let largest = 0, winner = '';
      for (let i = 0; i < ids.length; i++) {
        const id = ids[(start + i) % ids.length], size = groups.get(id)?.length ?? 0;
        if (size > largest) { largest = size; winner = id; }
      }
      const group = groups.get(winner)!, next = group.pop()!;
      if (!group.length) groups.delete(winner);
      outside?.delete(next);
      lastProject = winner;
      yield next;
    }
  }
}

export function selectTicket(candidates: Candidate[], lastProject: string | null, rotation: string[]): Candidate | undefined {
  return selectionOrder(candidates, lastProject, rotation).next().value ?? undefined;
}
const ticketMatchers = new Map<string, RegExp>();
const canonicalTicketKey = /^[A-Z0-9]+-[0-9]+$/i;
// Zero-width matches preserve overlapping keys such as APP-123A-4 and 123A-4.
const ticketReferences = /(?=(?:^|[^A-Z0-9])([A-Z0-9]+-[0-9]+)(?![0-9]))/gi;
const threadReferences = new WeakMap<RuntimeRun, { title: string; branch: string | null; keys: Set<string> }>();
function referencedKeys(thread: RuntimeRun) {
  const title = thread.title, branch = thread.branch;
  let entry = threadReferences.get(thread);
  if (!entry || entry.title !== title || entry.branch !== branch) {
    const keys = new Set<string>();
    for (const match of `${title}\n${branch ?? ''}`.matchAll(ticketReferences)) keys.add(match[1]!.toUpperCase());
    entry = { title, branch, keys }; threadReferences.set(thread, entry);
  }
  return entry.keys;
}
export function mentionsTicket(text: string, key: string): boolean {
  let matcher = ticketMatchers.get(key);
  if (!matcher) {
    matcher = new RegExp(`(?:^|[^A-Z0-9])${key}(?![0-9])`, 'i');
    if (ticketMatchers.size >= 512) ticketMatchers.delete(ticketMatchers.keys().next().value!);
    ticketMatchers.set(key, matcher);
  }
  return matcher.test(text);
}
// Subagents share their parent's worktree and branch; their titles name tickets they were only asked to read or redraft.
export function threadReferencesTicket(thread: RuntimeRun, projectId: string, key: string): boolean {
  return thread.projectId === projectId && !thread.isSubagent && (canonicalTicketKey.test(key) ? referencedKeys(thread).has(key.toUpperCase()) : mentionsTicket(`${thread.title}\n${thread.branch ?? ''}`, key));
}
const snapshotReferences = new WeakMap<readonly RuntimeRun[], Map<string, Map<string, RuntimeRun[]>>>();
const noThreads: readonly RuntimeRun[] = Object.freeze([]);
/** Only immutable snapshots can retain a bulk index; mutable inputs keep the per-thread predicate. */
export function threadsReferencingTicket(threads: readonly RuntimeRun[], projectId: string, key: string): readonly RuntimeRun[] {
  if (!canonicalTicketKey.test(key)) return threads.filter(thread => threadReferencesTicket(thread, projectId, key));
  let projects = snapshotReferences.get(threads);
  if (!projects) {
    if (!Object.isFrozen(threads) || !threads.every(thread => Object.isFrozen(thread))) return threads.filter(thread => threadReferencesTicket(thread, projectId, key));
    projects = new Map();
    for (const thread of threads) {
      if (thread.isSubagent) continue;
      for (const reference of referencedKeys(thread)) {
        if (!projects.has(thread.projectId)) projects.set(thread.projectId, new Map());
        const project = projects.get(thread.projectId)!;
        if (!project.has(reference)) project.set(reference, []);
        project.get(reference)!.push(thread);
      }
    }
    for (const project of projects.values()) for (const matches of project.values()) Object.freeze(matches);
    snapshotReferences.set(threads, projects);
  }
  return projects.get(projectId)?.get(key.toUpperCase()) ?? noThreads;
}

// The order the scheduler would take these tickets in if nothing else changed: each pick rotates projects as a real dispatch would.
export function queueOrder(candidates: Candidate[], lastProject: string | null, projectOrder: string[]): Candidate[] {
  return [...selectionOrder(candidates, lastProject, projectOrder)];
}
export function acceptsDifficulty(model: Pick<ModelPreset, 'maxDifficulty'>, ticket: Candidate): boolean {
  return ticket.difficulty !== undefined && difficulties.indexOf(ticket.difficulty) <= difficulties.indexOf(model.maxDifficulty);
}
export function selectAssignment(candidates: Candidate[], models: { preset: ModelPreset; driver: string }[], busy: Set<string>, lastProject: string | null, projectOrder: string[]) {
  for (const tier of ticketTiers(candidates)) {
    for (const model of models) {
      if (busy.has(model.driver)) continue;
      const ticket = selectTicket(tier.filter(t => acceptsDifficulty(model.preset, t)), lastProject, projectOrder);
      if (ticket) return { ...model, ticket };
    }
  }
  return undefined;
}

// Kanvil's native fields are authoritative; inconsistent label metadata fails closed.
export function taskDifficulty(task: Ticket) {
  const label = ticketDifficulty(task.labels ?? []);
  if (label && label !== task.difficulty) throw new Error('Native difficulty and label disagree');
  return task.difficulty ?? undefined;
}
// A choice recorded on the ticket that keeps every start off it, whatever the limits or overrides.
export function automationHold(task: Pick<Ticket, 'holdReason' | 'automationReady'>): string {
  if (task.holdReason) return `Ticket is on hold: ${task.holdReason}`;
  if (!task.automationReady) return 'Agent work is not enabled in Kanvil';
  return '';
}
// The ticket as it stands once its owner answers that hold: every other refusal still applies.
export function withoutHold(task: Ticket): Ticket {
  const kept = task.readiness?.reasons.filter(r => !['hold', 'not_enabled'].includes(r.code));
  return { ...task, automationReady: true, holdReason: null, ...task.readiness && kept!.length < task.readiness.reasons.length ? { readiness: { ready: !kept!.length, reasons: kept! } } : {} };
}
// Why a ticket is not starting: a code for programs and the sentence for people. `slot` names the full one it waits for.
export interface Hold { code: HoldCode; reason: string; slot?: string }
export function taskHold(task: Ticket): Hold | undefined {
  if (task.archived) return { code: 'ticket-archived', reason: 'Ticket is archived' };
  const hold = automationHold(task);
  if (hold) return { code: task.holdReason ? 'on-hold' : 'agent-work-off', reason: hold };
  if (task.readiness && !task.readiness.ready && !task.readiness.reasons.length) return { code: 'readiness-unconfirmed', reason: 'Kanvil has not confirmed readiness' };
  // The dependency walker retains its full chain view. Every other server gate remains mandatory.
  const gates = task.readiness?.reasons.filter(r => r.code !== 'dependency') ?? [];
  if (gates.length) return { code: gates.every(r => r.code === 'missing_difficulty') ? 'difficulty-missing' : 'not-ready', reason: gates.map(r => r.message).join('; ') };
}
