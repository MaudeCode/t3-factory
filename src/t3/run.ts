import { z } from 'zod';
import { DEFAULT_MONITORING_TIMEOUT_MINUTES, type RuntimeRun, type RunPhase } from '../runtime.ts';

// T3 orchestration protocol v2 thread shell. `status` is the latest run's status, or idle before any run.
const activeStatuses = ['preparing', 'queued', 'starting', 'running'] as const;
const stoppedStatuses = ['failed', 'interrupted', 'cancelled', 'rolled_back'] as const;
const at = z.iso.datetime({ offset: true });
export const threadSchema = z.object({
  id: z.string(), projectId: z.string(), title: z.string(), providerInstanceId: z.string(),
  // Session collection reads these straight from the shell, so they are validated here once.
  createdAt: z.string(), deletedAt: z.string().nullish(),
  modelSelection: z.object({ instanceId: z.string(), model: z.string() }).passthrough(),
  branch: z.string().nullable(), worktreePath: z.string().nullable(),
  updatedAt: at, latestUserMessageAt: at.nullable(), archivedAt: z.string().nullable(),
  status: z.enum(['idle', ...activeStatuses, 'waiting', 'completed', ...stoppedStatuses]),
  activeRunId: z.string().nullable(), latestRunId: z.string().nullish(), latestRunCompletedAt: at.nullish(),
  pendingRuntimeRequest: z.object({ kind: z.string(), id: z.string().optional(), createdAt: z.string() }).passthrough().nullable(),
  // T3 lists background work only once the latest run settles. Monitors include pull request watches.
  pendingBackgroundTasks: z.array(z.object({ taskId: z.string(), kind: z.string() }).passthrough()).default([]),
  // Pull requests the session linked; `watch` is set while T3 watches one for CI and review.
  pullRequests: z.array(z.object({ url: z.string(), source: z.string(), watch: z.unknown().optional() }).passthrough()).default([]),
  lineage: z.object({ parentThreadId: z.string().nullish(), relationshipToParent: z.string().nullish() }).passthrough().nullish(),
  settledOverride: z.enum(['settled', 'active']).nullable(),
  // The owner keeps a pinned thread, or one with automatic settlement turned off, in his list.
  pinnedAt: z.string().nullish(), autoSettleDisabledAt: z.string().nullish(),
  // Set by `T3.shell()`: the active run outlived every provider session, so it can never progress.
  orphanedRun: z.boolean().optional(),
}).passthrough();
export type Thread = z.infer<typeof threadSchema>;
/** How long a thread must be unchanged before its active run is checked for stopped provider sessions. */
export const ORPHANED_RUN_GRACE_MINUTES = 30;
const workerTask = (task: { kind: string }) => task.kind !== 'monitor' && task.kind !== 'command';
function background(t: Thread): 'working' | 'monitoring' | null {
  const tasks = t.pendingBackgroundTasks ?? [];
  return tasks.some(workerTask) ? 'working' : tasks.some(task => task.kind === 'monitor') ? 'monitoring' : null;
}
export function humanRequest(kind: string): boolean { return !['dynamic_tool_call', 'auth_refresh'].includes(kind); }
function awaitingInput(t: Thread): boolean { return t.pendingRuntimeRequest != null && humanRequest(t.pendingRuntimeRequest.kind); }
function active(t: Thread): boolean {
  // A waiting shell without a human request is a runtime handoff; keep its slot until T3 settles it.
  return t.pendingRuntimeRequest != null || t.activeRunId != null || t.status === 'waiting' || (activeStatuses as readonly string[]).includes(t.status);
}
export function waiting(t: Thread): boolean { return awaitingInput(t) && background(t) !== 'working'; }
/** T3 still awaits CI on the head of a pull request it watches for this thread. */
export function checksRunning(pr: Thread['pullRequests'][number]): boolean {
  return pr.watch != null && typeof pr.watch === 'object' && Reflect.get(pr.watch, 'checksPending') === true;
}
function expiredMonitor(t: Thread, timeoutMinutes: number): boolean {
  if (background(t) !== 'monitoring' || active(t) || !['idle', 'completed'].includes(t.status)) return false;
  // A watch whose pull request is still running CI is progressing: it keeps the slot and is never stopped as stalled.
  // T3 wakes the thread when the checks finish, and that turn restarts the idle clock.
  if (t.pullRequests.some(checksRunning)) return false;
  const lastActivity = Math.max(Date.parse(t.updatedAt), Date.parse(t.latestRunCompletedAt ?? t.updatedAt));
  return Number.isFinite(lastActivity) && Date.now() - lastActivity >= timeoutMinutes * 60_000;
}
export function stalledMonitor(t: Thread, timeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES): boolean {
  return !t.pendingBackgroundTasks.some(task => task.kind === 'command') && expiredMonitor(t, timeoutMinutes);
}
export function executing(t: Thread, timeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES, includeMonitoring = true): boolean {
  if (background(t) === 'working') return true;
  if (waiting(t) || t.orphanedRun) return false;
  if (active(t)) return true;
  if ((stoppedStatuses as readonly string[]).includes(t.status)) return false;
  return includeMonitoring && background(t) === 'monitoring' && !expiredMonitor(t, timeoutMinutes);
}
/** A settled turn whose local commands will resume it. No provider executes; the running job retains its automatic-run reservation. */
export function commandWait(t: Thread, timeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES): boolean {
  return t.pendingBackgroundTasks.some(task => task.kind === 'command') && !t.orphanedRun && !(stoppedStatuses as readonly string[]).includes(t.status) &&
    !waiting(t) && !executing(t, timeoutMinutes);
}
/** Provider usage excludes local commands and resolves stale child-task markers through the live shell. */
export function providerExecuting(t: Thread, threads: ReadonlyMap<string, Thread>, timeoutMinutes = DEFAULT_MONITORING_TIMEOUT_MINUTES, seen = new Set<string>()): boolean {
  if (seen.has(t.id)) return false;
  seen.add(t.id);
  if (!awaitingInput(t) && !t.orphanedRun && active(t)) return true;
  for (const task of t.pendingBackgroundTasks) {
    if (!workerTask(task)) continue;
    if (task.kind === 'subagent' && typeof task.childThreadId === 'string') {
      const child = threads.get(task.childThreadId);
      if (child) {
        // ponytail: native idle children lack a run lifecycle; protect fresh markers until T3 exposes terminal task state.
        const lastActivity = Math.max(Date.parse(t.updatedAt), Date.parse(child.updatedAt));
        if (child.status === 'idle' && Date.now() - lastActivity < timeoutMinutes * 60_000) return true;
        if (providerExecuting(child, threads, timeoutMinutes, seen)) return true;
        continue;
      }
    }
    return true; // Unknown workers remain protected until their activity can be established.
  }
  return false;
}

const runLists = new WeakMap<readonly Thread[], readonly RuntimeRun[]>();

/** Map an immutable snapshot once. Monitor deadlines are evaluated when the scheduler reads the phase. */
export function projectRuns(threads: readonly Thread[]): readonly RuntimeRun[] {
  const previous = runLists.get(threads);
  if (previous) return previous;
  let byId: Map<string, Thread> | undefined;
  const runs = threads.map((thread): RuntimeRun => {
    const { id, projectId, title, providerInstanceId, branch, worktreePath, updatedAt, latestUserMessageAt, latestRunCompletedAt, archivedAt, status } = thread;
    let revision: string | undefined;
    return Object.freeze({
      id, projectId, title, providerInstanceId, branch, worktreePath, updatedAt, latestUserMessageAt, latestRunCompletedAt, archivedAt, status,
      latestTurnId: thread.latestRunId,
      parent: thread.lineage ? { id: thread.lineage.parentThreadId, relationship: thread.lineage.relationshipToParent } : null,
      pendingInput: thread.pendingRuntimeRequest && { kind: thread.pendingRuntimeRequest.kind, id: thread.pendingRuntimeRequest.id, createdAt: thread.pendingRuntimeRequest.createdAt },
      backgroundWork: thread.pendingBackgroundTasks.map(task => ({ id: task.taskId, kind: task.kind, childRunId: typeof task.childThreadId === 'string' ? task.childThreadId : undefined })),
      modelProviderId: thread.modelSelection.instanceId,
      pullRequests: thread.pullRequests.map(pr => ({ url: pr.url, source: pr.source, watching: pr.watch != null })),
      isSubagent: thread.lineage?.relationshipToParent === 'subagent',
      subagentOf: thread.lineage?.relationshipToParent === 'subagent' ? thread.lineage.parentThreadId ?? null : null,
      settlement: thread.settledOverride,
      autoSettleAllowed: thread.settledOverride === null && !thread.pinnedAt && !thread.autoSettleDisabledAt,
      hasActiveRun: thread.activeRunId != null,
      hasQueuedWork: status === 'waiting' || (activeStatuses as readonly string[]).includes(status),
      orphaned: !!thread.orphanedRun,
      phase(timeout = DEFAULT_MONITORING_TIMEOUT_MINUTES, includeMonitoring = true): RunPhase {
        if (waiting(thread)) return 'waiting-on-human';
        if (executing(thread, timeout, includeMonitoring)) return 'executing';
        return thread.orphanedRun ? 'orphaned' : 'settled';
      },
      stalledMonitor: (timeout: number) => stalledMonitor(thread, timeout),
      waitingForCommands: (timeout: number) => commandWait(thread, timeout),
      providerExecuting(timeout: number) {
        byId ??= new Map(threads.map(run => [run.id, run]));
        return providerExecuting(thread, byId, timeout);
      },
      revision: () => revision ??= JSON.stringify(thread),
    });
  });
  if (Object.isFrozen(threads)) { Object.freeze(runs); runLists.set(threads, runs); }
  return runs;
}
