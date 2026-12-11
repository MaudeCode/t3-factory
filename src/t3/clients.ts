import { readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { threadSchema, humanRequest, projectRuns, checksRunning, ORPHANED_RUN_GRACE_MINUTES, type Thread } from './run.ts';
import type { Config } from '../config.ts';
import type { ConversationItem, PreparedRun, Runtime, RuntimeRun, RuntimeToolCall } from '../runtime.ts';
import { callT3Rpc, subscribeT3Shell, T3Rpc, type RpcAction } from './rpc.ts';
import { ReadContext, readContext, waitFor, readAll, readPhase } from '../read-context.ts';

/** T3 orchestration protocol this client speaks; T3 rejects other versions. */
export const ORCHESTRATION_PROTOCOL = 2;
const ORCHESTRATION_PROTOCOL_HEADER = 'x-t3-orchestration-protocol', ORCHESTRATION_PROTOCOL_QUERY_PARAM = 'orchestrationProtocol';

const sessionSchema = z.object({
  id: z.string(), projectId: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullish(),
  lineage: z.object({ relationshipToParent: z.string().nullish() }).passthrough().nullish(),
}).passthrough();
export type Session = z.infer<typeof sessionSchema>;
const turnItemSchema = z.object({
  id: z.string(), threadId: z.string(), type: z.string(), ordinal: z.number(), startedAt: z.string(), updatedAt: z.string().nullish(),
  messageId: z.string().nullish(), text: z.string().nullish(),
}).passthrough();
export type TurnItem = z.infer<typeof turnItemSchema>;

const toolCallSchema = z.object({ status: z.string().nullish(), toolName: z.string().nullish(), toolSource: z.object({ key: z.string() }).nullish(), output: z.unknown().optional() });
function projectToolCall(item: unknown): RuntimeToolCall | undefined {
  const call = toolCallSchema.safeParse(item).data;
  if (!call) return;
  let output = call.output;
  // Codex returns the result object; Claude wraps it as JSON text in `content`.
  const wrapped = z.object({ content: z.string() }).safeParse(output).data;
  if (wrapped) { try { output = JSON.parse(wrapped.content); } catch { output = undefined; } }
  const state = call.status === 'completed' ? 'completed' : ['idle', 'pending', 'running', 'waiting'].includes(call.status ?? '') ? 'pending' : 'other';
  const key = call.toolSource?.key;
  return { state, name: call.toolName, server: key?.startsWith('mcp:') ? key.slice(4) : undefined, output };
}

const shellSchema = z.object({ threads: z.array(threadSchema), archivedThreads: z.array(threadSchema).default([]), projects: z.array(z.object({ id: z.string(), title: z.string(), workspaceRoot: z.string() }).passthrough()) });
const providerPayloadSchema = z.object({ providers: z.array(z.object({
      instanceId: z.string(), driver: z.string(), status: z.string(), installed: z.boolean(), enabled: z.boolean(),
      models: z.array(z.object({ slug: z.string(), aliases: z.array(z.string()).optional() }).passthrough()),
      usageLimits: z.object({ checkedAt: z.string(), unavailable: z.unknown().optional(), windows: z.array(z.object({
        id: z.string(), usedPercent: z.number(), resetsAt: z.string().optional(), windowDurationMins: z.number().optional(),
      }).passthrough()) }).passthrough().optional(),
    }).passthrough()) });
// Wire values are JSON. Freeze each new node once, retaining already-frozen entities
// across shell versions so readers can share them without copying the global state.
function immutableProjection<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) immutableProjection(child);
    Object.freeze(value);
  }
  return value;
}
type Provider = z.infer<typeof providerPayloadSchema>['providers'][number];
// The thread fields admission classifies jobs, slots and owner activity by. Message content, token counts, updatedAt and
// latestUserMessageAt move with every streamed event and stay out: the idle-window deadline and recheck interval cover time.
const admissionThread = (t: Thread) => [t.id, t.projectId, t.title, t.branch, t.worktreePath, t.providerInstanceId, t.modelSelection.instanceId, t.modelSelection.model,
  t.archivedAt, t.deletedAt ?? null, t.status, t.activeRunId, t.latestRunCompletedAt ?? null, t.pendingRuntimeRequest && [t.pendingRuntimeRequest.kind, t.pendingRuntimeRequest.createdAt],
  t.pendingBackgroundTasks.map(task => [task.taskId, task.kind, task.childThreadId ?? null]), t.pullRequests.map(pr => [pr.url, pr.source, pr.watch != null, checksRunning(pr)]),
  t.lineage?.parentThreadId ?? null, t.lineage?.relationshipToParent ?? null, t.settledOverride, t.pinnedAt ?? null, t.autoSettleDisabledAt ?? null, !!t.orphanedRun, t.activeProviderThreadId ?? null];
const ASYNC_USAGE_WAIT_MS = 10_000;
const ASYNC_USAGE_POLL_MS = 200;

function isAsyncUsageSettled(providers: Provider[], instanceId: string, requestedAt: number, previousCheckedAt?: string) {
  const provider = providers.find(row => row.instanceId === instanceId);
  if (!provider || !provider.enabled || !provider.installed || provider.status !== 'ready') return true;
  const limits = provider.usageLimits;
  if (!limits) return false;
  const unavailable = limits.unavailable as { reason?: unknown } | undefined;
  if (unavailable && unavailable.reason !== 'probeFailed') return true;
  if ((limits as { needsUsageAccess?: unknown }).needsUsageAccess === true) return true;
  const checked = Date.parse(limits.checkedAt);
  if (!Number.isFinite(checked) || checked < requestedAt - 1000) return false;
  return previousCheckedAt === undefined || limits.checkedAt !== previousCheckedAt;
}

const account = (p: Provider) => { const auth = (p as { auth?: { email?: unknown; workspaceId?: unknown } }).auth; return JSON.stringify([typeof auth?.email === 'string' ? auth.email.toLowerCase() : null, auth?.workspaceId ?? null]); };
// A refused T3 request keeps its status and JSON body, so a caller can tell an authoritative answer from a failure.
export class T3HttpError extends Error {
  readonly status: number; readonly body: unknown;
  constructor(path: string, status: number, body: unknown) { super(`T3 ${path} returned HTTP ${status}`); this.status = status; this.body = body; }
}
const cleanupProjection = z.object({
  thread: z.object({ id: z.string(), projectId: z.string(), worktreePath: z.string().nullable(), branch: z.string().nullable() }).passthrough(),
  runs: z.array(z.object({ status: z.string() })),
  runtimeRequests: z.array(z.object({ status: z.string(), resolvedAt: z.string().nullable() })),
  messages: z.array(z.object({ role: z.string(), createdAt: z.string() })),
  turnItems: z.array(z.object({ type: z.string(), status: z.string() })),
  providerThreads: z.array(z.object({ pendingBackgroundTasks: z.array(z.object({ kind: z.string() })).nullish() })),
  subagents: z.array(z.object({ status: z.string() })),
}).passthrough();
const launchReceipt = z.object({
  threadId: z.string(),
  projection: z.object({
    thread: z.object({ branch: z.string().nullable(), worktreePath: z.string().nullable() }),
    runs: z.array(z.object({ id: z.string() })),
  }),
});
const threadNotFoundSchema = z.object({ _tag: z.literal('EnvironmentResourceNotFoundError'), code: z.literal('not_found'), reason: z.literal('thread_not_found') }).passthrough();
export class T3 implements Runtime {
  readonly config: Omit<Config['runtime'], 'kind'>;
  private readonly orphanVerdicts = new Map<string, boolean>();
  private readonly providerSnapshots = new Map<string, { generation: number; at: number; pending: ReturnType<T3['readProviders']>; settled: boolean }>();
  private credential?: { stamp: string; token: string; expiresAt?: string };
  private readonly rpc: T3Rpc;
  private readonly persistent: boolean;
  private readonly readLifetime = new ReadContext();
  private shellEpoch = 0;
  // Admission rows of the live shell, keyed `location:threadId`, and its project list; the counter moves only when one differs.
  private admissionRows = new Map<string, string>();
  private admissionProjects = '';
  private admissionCount = 0;
  private readonly inventories = new WeakMap<z.infer<typeof shellSchema>, readonly Thread[]>();
  private shellView?: { archiveComplete: boolean; epoch: number; sequence: number; value: z.infer<typeof shellSchema> };
  private providerView?: { epoch: number; value: z.infer<typeof providerPayloadSchema>['providers'] };
  private streams?: Promise<void>;
  private connectionCredentialStamp?: string;
  private credentialGeneration = 0;
  private orphanProbe?: Promise<void>;
  private projectionChanged?: (item: unknown) => void;
  private shellRead?: { at: number; epoch: number; fresh: boolean; settled: boolean; pending: ReturnType<T3['readShell']> };
  private readonly drivers = new Map<string, string>();
  private readonly observedUsage = new Map<string, string | null>();
  private readonly quotaReadings = new Map<string, { generation: number; provider: Provider }>();
  private readonly providerWaiters = new Set<() => void>();
  /** The service's quota recovery owner: false when a refresh failed or a retained reading served, true after a fresh forced read. */
  onQuota?: (instanceId: string, healthy: boolean) => void;
  constructor(config: Omit<Config['runtime'], 'kind'>, options: { persistent?: boolean } = {}) {
    this.config = config; this.persistent = !!options.persistent; this.rpc = new T3Rpc(() => this.socketUrl());
  }
  private readCredential() {
    const stat = statSync(this.config.credentialFile), stamp = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    if (this.credential?.stamp !== stamp) this.credential = { ...z.object({ token: z.string().min(1), expiresAt: z.string().optional() }).passthrough().parse(JSON.parse(readFileSync(this.config.credentialFile, 'utf8'))), stamp };
    if (this.credential.expiresAt && Date.parse(this.credential.expiresAt) <= Date.now()) throw new Error('T3 scheduler credential expired');
    return this.credential;
  }
  private authenticateRpc() {
    const stamp = this.readCredential().stamp;
    if (this.connectionCredentialStamp && this.connectionCredentialStamp !== stamp) { this.credentialGeneration++; this.shellView = undefined; this.providerView = undefined; this.shellRead = undefined; this.shellEpoch++; this.providerSnapshots.clear(); this.observedUsage.clear(); this.orphanVerdicts.clear(); this.notifyProviderWaiters(); this.rpc.reset(); }
    this.connectionCredentialStamp = stamp;
  }
  private rpcCall(action: RpcAction) { if (this.persistent) this.authenticateRpc(); return this.persistent ? this.rpc.call(action) : this.socketUrl().then(url => callT3Rpc(url, action)); }
  async close() { this.readLifetime.controller.abort(new Error('T3 client closed')); this.notifyProviderWaiters(); await this.rpc.close(); await Promise.allSettled([this.streams, this.orphanProbe]); }
  get liveProviders() { if (!this.persistent) return false; this.authenticateRpc(); return !!this.providerView && this.rpc.isLive(this.providerView.epoch); }
  peekProvider(instanceId: string) { return this.liveProviders ? structuredClone(this.providerView!.value.find(provider => provider.instanceId === instanceId)) : undefined; }
  invalidateShell(applied = false) {
    this.shellEpoch++;
    if (!applied && this.shellView) this.shellView.archiveComplete = false;
  }
  /** Changes when a live shell or provider field admission reads changes, not on every streamed event; undefined unless both views are live. */
  admissionRevision() {
    if (!this.liveProviders) return;
    const view = this.shellView;
    if (!view || !this.rpc.isLive(view.epoch)) return;
    this.probeOrphans(view.value.threads);
    // The epoch keeps a reconnect from repeating an earlier connection's revision.
    return `${view.epoch}:${this.admissionCount}`;
  }
  // Like peekShell, only an active thread carries its orphan verdict.
  private admissionRow(location: 'active' | 'archive', t: Thread) {
    return JSON.stringify(admissionThread(location === 'active' && this.orphanVerdicts.get(`${t.id}:${t.updatedAt}`) ? { ...t, orphanedRun: true } : t));
  }
  private trackRow(key: string, row: string | undefined) {
    if (this.admissionRows.get(key) === row) return;
    if (row === undefined) this.admissionRows.delete(key); else this.admissionRows.set(key, row);
    this.admissionCount++;
  }
  private trackThread(id: string, location?: 'active' | 'archive', thread?: Thread) {
    this.trackRow(`active:${id}`, location === 'active' ? this.admissionRow('active', thread!) : undefined);
    this.trackRow(`archive:${id}`, location === 'archive' ? this.admissionRow('archive', thread!) : undefined);
  }
  private trackProjects(projects: z.infer<typeof shellSchema>['projects']) {
    const next = JSON.stringify(projects.map(p => [p.id, p.title, p.workspaceRoot]).sort());
    if (next !== this.admissionProjects) { this.admissionProjects = next; this.admissionCount++; }
  }
  // A snapshot rebuilds every row and counts a change only when its admission content differs.
  private trackShell(value: z.infer<typeof shellSchema>) {
    const rows = new Map<string, string>();
    for (const t of value.threads) rows.set(`active:${t.id}`, this.admissionRow('active', t));
    for (const t of value.archivedThreads) rows.set(`archive:${t.id}`, this.admissionRow('archive', t));
    if (rows.size !== this.admissionRows.size || [...rows].some(([key, row]) => this.admissionRows.get(key) !== row)) { this.admissionRows = rows; this.admissionCount++; }
    this.trackProjects(value.projects);
  }
  // An orphan verdict changed: re-derive the live active thread it describes.
  private trackVerdict(key: string) {
    for (const t of this.shellView?.value.threads ?? []) if (`${t.id}:${t.updatedAt}` === key) this.trackRow(`active:${t.id}`, this.admissionRow('active', t));
  }
  async request(path: string, body?: unknown): Promise<unknown> {
    return readPhase(path === '/api/orchestration/shell' ? 't3.shell' : path === '/api/auth/websocket-ticket' ? 't3.socket-ticket' : 't3.thread', async signal => {
      const credential = this.readCredential();
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
      for (let attempt = 0; ; attempt++) {
        try {
          const r = await fetch(new URL(path, this.config.url), {
            method: body === undefined ? 'GET' : 'POST', redirect: 'error',
            headers: { Authorization: `Bearer ${credential.token}`, 'Content-Type': 'application/json', [ORCHESTRATION_PROTOCOL_HEADER]: String(ORCHESTRATION_PROTOCOL) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: requestSignal,
          });
          if (r.status === 400) await this.assertProtocol();
          if (!r.ok) throw new T3HttpError(path, r.status, await r.json().catch(() => null));
          return await r.json();
        } catch (error) {
          const cause = error instanceof Error ? error.cause : undefined;
          const closed = cause !== null && typeof cause === 'object' && 'code' in cause && cause.code === 'UND_ERR_SOCKET';
          // Retry only a cut-off read, once, within the original budget. Never replay a POST.
          if (attempt === 0 && body === undefined && closed && !requestSignal.aborted) continue;
          throw error;
        }
      }
    });
  }
  /** T3 rejects an unsupported protocol header with a bare 400; name the mismatch when its descriptor shows one. */
  private async assertProtocol() {
    let server: number;
    try {
      // Hosts from before protocol negotiation omit the version and speak v1.
      server = (await this.environment()).orchestrationProtocolVersion ?? 1;
    } catch { return; }
    if (server !== ORCHESTRATION_PROTOCOL) throw new Error(`T3 orchestration protocol mismatch (scheduler speaks v${ORCHESTRATION_PROTOCOL}, server requires v${server})`);
  }
  async environment() {
    return readPhase('t3.environment', async signal => {
      const r = await fetch(new URL('/.well-known/t3/environment', this.config.url), { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(`T3 environment descriptor returned HTTP ${r.status}`);
      return z.object({ environmentId: z.string().min(1).optional(), orchestrationProtocolVersion: z.number().int().optional() }).parse(await r.json());
    });
  }
  async threadLink(id: string) {
    const { environmentId } = await this.environment();
    if (!environmentId) throw new Error('T3 did not report its environment ID');
    return `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(id)}`;
  }
  get autonomousRunIds() { return this.config?.autonomousThreadIds; }
  async snapshot(includeArchived = false, fresh = false) {
    const shell = await this.shell(includeArchived, fresh);
    return { runs: projectRuns(shell.threads), projects: shell.projects };
  }
  async inventorySnapshot() {
    const live = this.shellView?.archiveComplete ? this.peekShell() : undefined;
    if (!live) return this.snapshot(true, true);
    let threads = this.inventories.get(live);
    if (!threads) {
      threads = Object.freeze(this.withArchive(live));
      this.inventories.set(live, threads);
    }
    return { runs: projectRuns(threads), projects: live.projects };
  }
  peekSnapshot() {
    const shell = this.peekShell();
    return shell && { runs: projectRuns(shell.threads), projects: shell.projects };
  }
  async projects() { return z.object({ projects: shellSchema.shape.projects }).parse(await this.request('/api/orchestration/shell')).projects; }
  runLink(id: string) { return this.threadLink(id); }
  runMissing(id: string) { return this.threadMissing(id); }
  async settleRun({ id, updatedAt }: RuntimeRun) {
    await this.dispatch({ type: 'thread.auto-settle', commandId: randomUUID(), threadId: id, snapshotAt: updatedAt });
  }
  detachWorkspace({ id, worktreePath }: Pick<RuntimeRun, 'id' | 'worktreePath'>) {
    return this.dispatch({ type: 'thread.metadata.update', commandId: randomUUID(), threadId: id, expectedWorktreePath: worktreePath, worktreePath: null, branch: null });
  }

  async shell(includeArchived = false, fresh = false): Promise<z.infer<typeof shellSchema>> {
    const live = !includeArchived ? this.peekShell() : undefined;
    if (live) return live;
    if (this.persistent) this.authenticateRpc();
    const generation = this.credentialGeneration;
    let entry = this.shellRead;
    if (!entry || entry.epoch !== this.shellEpoch || (!this.persistent && entry.settled) || (fresh ? entry.settled || !entry.fresh || entry.at < (readContext()?.startedAt ?? Date.now()) : entry.settled && Date.now() - entry.at > 1000)) {
      const pending = this.readLifetime.run(() => this.readShell());
      entry = { at: Date.now(), epoch: this.shellEpoch, fresh, settled: false, pending }; this.shellRead = entry;
      const owned = entry;
      void pending.then(() => { owned.settled = true; }, () => { if (this.shellRead === owned) this.shellRead = undefined; });
    }
    const pending = entry.pending;
    // Every caller shares this frozen reading, like the live view; the archived merge builds its own list.
    const shell = await readPhase('t3.shell', signal => waitFor(pending, signal));
    if (this.persistent) { this.authenticateRpc(); if (generation !== this.credentialGeneration) return this.shell(includeArchived, fresh); }
    if (!includeArchived) return shell;
    return { ...shell, threads: this.withArchive(shell) };
  }
  private withArchive(shell: z.infer<typeof shellSchema>) {
    const active = new Set(shell.threads.map(thread => thread.id));
    return [...shell.threads, ...shell.archivedThreads.filter(thread => !active.has(thread.id))];
  }
  peekShell() {
    if (!this.persistent) return;
    this.authenticateRpc();
    const view = this.shellView;
    if (!view || !this.rpc.isLive(view.epoch)) return;
    this.probeOrphans(view.value.threads);
    if (!view.value.threads.some(thread => this.orphanVerdicts.get(`${thread.id}:${thread.updatedAt}`))) return view.value;
    const threads = view.value.threads.map(thread => this.orphanVerdicts.get(`${thread.id}:${thread.updatedAt}`) ? immutableProjection({ ...thread, orphanedRun: true }) : thread);
    return immutableProjection({ ...view.value, threads });
  }
  private async readShell() {
    const shell = shellSchema.parse(await this.request('/api/orchestration/shell'));
    const candidates = new Set<string>();
    // Probe concurrently so slow reads cost one request timeout, not one per stale thread.
    await readAll(shell.threads.map(async t => {
      if (t.activeRunId == null || (t.pendingRuntimeRequest != null && humanRequest(t.pendingRuntimeRequest.kind)) || Date.now() - Date.parse(t.updatedAt) < ORPHANED_RUN_GRACE_MINUTES * 60_000) return;
      const key = `${t.id}:${t.updatedAt}`;
      candidates.add(key);
      if (!this.orphanVerdicts.has(key)) {
        const verdict = await this.orphaned(t);
        if (verdict !== undefined) { this.orphanVerdicts.set(key, verdict); this.trackVerdict(key); }
        else if (!this.persistent) this.shellRead = undefined;
      }
      if (this.orphanVerdicts.get(key)) t.orphanedRun = true;
    }));
    for (const key of this.orphanVerdicts.keys()) if (!candidates.has(key)) { this.orphanVerdicts.delete(key); this.trackVerdict(key); }
    return immutableProjection(shell);
  }
  private probeOrphans(threads: Thread[]) {
    if (this.orphanProbe) return;
    const candidates = threads.filter(thread => thread.activeRunId != null && !(thread.pendingRuntimeRequest && humanRequest(thread.pendingRuntimeRequest.kind)) && Date.now() - Date.parse(thread.updatedAt) >= ORPHANED_RUN_GRACE_MINUTES * 60_000 && !this.orphanVerdicts.has(`${thread.id}:${thread.updatedAt}`));
    if (!candidates.length) return;
    this.orphanProbe = this.readLifetime.run(async () => {
      let changed = false;
      for (let at = 0; at < candidates.length; at += 6) {
        this.readLifetime.check();
        await readAll(candidates.slice(at, at + 6).map(async thread => {
          const verdict = await this.orphaned(thread);
          if (verdict !== undefined && this.shellView?.value.threads.some(current => current.id === thread.id && current.updatedAt === thread.updatedAt)) {
            this.orphanVerdicts.set(`${thread.id}:${thread.updatedAt}`, verdict); this.trackVerdict(`${thread.id}:${thread.updatedAt}`); changed ||= verdict;
          }
        }));
      }
      if (changed) this.projectionChanged?.({ kind: 'runtime.probed' });
    }).catch(() => {}).finally(() => { this.orphanProbe = undefined; });
  }
  private applyShell(item: unknown, epoch: number) {
    if (!this.rpc.isLive(epoch)) return;
    const event = z.object({ kind: z.string() }).passthrough().parse(item);
    if (event.kind === 'synchronized') return;
    if (event.kind === 'snapshot') {
      const value = shellSchema.extend({ snapshotSequence: z.number().int().nonnegative() }).parse(event.snapshot);
      if (event.resolvedRepositoryIdentityRoots !== undefined) {
        const roots = z.array(z.string()).parse(event.resolvedRepositoryIdentityRoots), view = this.shellView;
        // Native enrichment is a marked, partial project snapshot, not a new shell.
        // Its high-water mark cannot skip application events still arriving on the feed.
        if (view?.epoch === epoch && value.snapshotSequence >= view.sequence) {
          const enriched = new Map(value.projects.filter(project => roots.includes(project.workspaceRoot)).map(project => [project.id, project]));
          const projects = view.value.projects.map(current => {
            const project = enriched.get(current.id);
            return project?.workspaceRoot === current.workspaceRoot ? project : current;
          });
          view.value = immutableProjection({ ...view.value, projects });
          this.trackProjects(projects);
        }
        return;
      }
      if (!this.shellView || this.shellView.epoch !== epoch || value.snapshotSequence >= this.shellView.sequence) {
        const archiveComplete = Array.isArray(Reflect.get(event.snapshot as object, 'archivedThreads'));
        this.shellView = { archiveComplete, epoch, sequence: value.snapshotSequence, value: immutableProjection(value) };
        this.trackShell(value);
      }
      return;
    }
    const sequence = z.number().int().nonnegative().parse(event.sequence), view = this.shellView;
    if (!view || view.epoch !== epoch) return;
    if (sequence < view.sequence) return;
    if (sequence > view.sequence + 1) view.archiveComplete = false;
    const next = { ...view.value };
    if (event.kind === 'thread.updated') {
      const thread = threadSchema.parse(event.thread), location = z.enum(['active', 'archive']).parse(event.location);
      next.threads = next.threads.filter(current => current.id !== thread.id); next.archivedThreads = next.archivedThreads.filter(current => current.id !== thread.id);
      (location === 'active' ? next.threads : next.archivedThreads).push(thread);
      this.trackThread(thread.id, location, thread);
    } else if (event.kind === 'thread.removed') {
      const id = z.string().parse(event.threadId); next.threads = next.threads.filter(thread => thread.id !== id); next.archivedThreads = next.archivedThreads.filter(thread => thread.id !== id);
      this.trackThread(id);
    } else if (event.kind === 'project.updated') {
      const project = shellSchema.shape.projects.element.parse(event.project); next.projects = [...next.projects.filter(current => current.id !== project.id), project];
      this.trackProjects(next.projects);
    } else if (event.kind === 'project.removed') {
      const id = z.string().parse(event.projectId); next.projects = next.projects.filter(project => project.id !== id); next.threads = next.threads.filter(thread => thread.projectId !== id); next.archivedThreads = next.archivedThreads.filter(thread => thread.projectId !== id);
      for (const thread of [...view.value.threads, ...view.value.archivedThreads]) if (thread.projectId === id) this.trackThread(thread.id);
      this.trackProjects(next.projects);
    } else { this.shellView = undefined; throw new Error('Unsupported T3 shell stream event'); }
    view.sequence = sequence; view.value = immutableProjection(next);
  }
  /** T3 can leave a run active after its provider session stopped. Any doubt keeps the run executing. */
  private async orphaned(t: Thread): Promise<boolean | undefined> {
    try {
      const { projection } = z.object({ projection: z.object({
        runs: z.array(z.object({ id: z.string(), status: z.string() }).passthrough()),
        providerSessions: z.array(z.object({ status: z.string() }).passthrough()),
      }).passthrough() }).parse(await this.request(`/api/orchestration/threads/${encodeURIComponent(t.id)}/bounded`));
      const run = projection.runs.find(r => r.id === t.activeRunId);
      return !!run && ['preparing', 'starting', 'running', 'waiting'].includes(run.status) &&
        projection.providerSessions.length > 0 && projection.providerSessions.every(s => ['stopped', 'error'].includes(s.status));
    } catch { return undefined; }
  }
  // Only activity and recent history may share a capture. Control and ownership checks always read directly.
  private readonly recentReads = new Map<string, Promise<unknown>>();
  private async recentProjection(id: string): Promise<unknown> {
    const path = `/api/orchestration/threads/${encodeURIComponent(id)}/bounded`;
    if (!this.persistent) return this.request(path);
    readContext()?.check();
    this.authenticateRpc();
    const generation = this.credentialGeneration;
    const key = JSON.stringify([id, generation, this.shellEpoch, this.shellView?.epoch, this.shellView?.sequence]);
    let pending = this.recentReads.get(key);
    if (!pending) {
      pending = this.readLifetime.run(() => this.request(path));
      this.recentReads.set(key, pending);
      const remove = () => this.recentReads.delete(key);
      void pending.then(remove, remove);
    }
    const shared = pending;
    const result = await readPhase('t3.thread', signal => waitFor(shared, signal));
    this.authenticateRpc();
    return generation === this.credentialGeneration ? result : this.recentProjection(id);
  }
  async detail(id: string) {
    // The bounded snapshot keeps every runtime request and the recent conversation window.
    const { projection } = z.object({ projection: z.object({
      messages: z.array(z.object({ id: z.string(), role: z.string(), text: z.string(), createdAt: z.string() }).passthrough()),
      runtimeRequests: z.array(z.object({ kind: z.string(), status: z.string(), resolvedAt: z.string().nullable() }).passthrough()),
    }).passthrough() }).parse(await this.recentProjection(id));
    // Tool calls and auth refreshes resolve without a person; approvals and questions need one.
    const responses = projection.runtimeRequests.filter(r => r.status === 'resolved' && r.resolvedAt && humanRequest(r.kind)).map(r => ({ createdAt: r.resolvedAt! }));
    return { messages: projection.messages, responses };
  }
  /** Every top-level session T3 still exposes, including settled and archived ones; subagent and deleted threads are not sessions. */
  async sessions(): Promise<Session[]> {
    // A persistent client's shell was validated when it arrived; only the one-shot path reads raw JSON.
    const shell = this.persistent ? await this.shell() : z.object({ threads: z.array(sessionSchema), archivedThreads: z.array(sessionSchema).default([]) }).passthrough().parse(await this.request('/api/orchestration/shell'));
    return [...shell.threads, ...shell.archivedThreads].filter(t => !t.deletedAt && t.lineage?.relationshipToParent !== 'subagent');
  }
  /** Message and tool-call turn items, oldest first: the recent bounded window without a cursor, else the older page behind `cursor`. */
  async conversation(id: string, cursor?: string): Promise<{ items: TurnItem[]; cursor: string | null; more: boolean }> {
    const base = `/api/orchestration/threads/${encodeURIComponent(id)}`;
    // Only message and tool-call items are parsed; other turn item kinds may carry any shape.
    const messages = (items: unknown[]) => z.array(z.object({ type: z.string() }).passthrough()).parse(items).filter(i => i.type === 'assistant_message' || i.type === 'user_message' || i.type === 'dynamic_tool').map(i => turnItemSchema.parse(i)).filter(i => i.threadId === id);
    if (cursor === undefined) {
      const page = z.object({ historyCursor: z.string().nullable(), hasMoreHistory: z.boolean(), projection: z.object({ turnItems: z.array(z.unknown()) }).passthrough() }).passthrough().parse(await this.recentProjection(id));
      return { items: messages(page.projection.turnItems), cursor: page.historyCursor, more: page.hasMoreHistory };
    }
    const page = z.object({ items: z.array(z.object({ sourceThreadId: z.string(), item: z.unknown() }).passthrough()), nextCursor: z.string().nullable(), hasMoreHistory: z.boolean() }).passthrough()
      .parse(await this.request(`${base}/history?cursor=${encodeURIComponent(cursor)}&view=activity`));
    // Entries inherited from another thread keep their source; a fork's copies are not this session's own reports.
    return { items: messages(page.items.filter(e => e.sourceThreadId === id).map(e => e.item)), cursor: page.nextCursor, more: page.hasMoreHistory };
  }
  /** One full turn item; snapshots and history pages omit tool output. */
  async turnItem(threadId: string, itemId: string) {
    return z.object({ item: z.unknown().nullable() }).passthrough().parse(await this.rpcCall({ type: 'turn-item', threadId, itemId })).item;
  }
  async readConversation(id: string, cursor?: string) {
    const page = await this.conversation(id, cursor);
    return { ...page, items: page.items.map(({ id, type, ordinal, startedAt, updatedAt, messageId, text, ...tool }): ConversationItem => ({
      id, ordinal, startedAt, updatedAt, messageId, text,
      role: type === 'user_message' ? 'user' : type === 'assistant_message' ? 'assistant' : undefined,
      tool: type === 'dynamic_tool' ? projectToolCall(tool) : undefined,
    })) };
  }
  async readToolCall(id: string, itemId: string) { return projectToolCall(await this.turnItem(id, itemId)); }
  async socketUrl() {
    const stamp = this.readCredential().stamp;
    const ticket = z.object({ ticket: z.string() }).passthrough().parse(await this.request('/api/auth/websocket-ticket', {}));
    if (this.readCredential().stamp !== stamp) throw new Error('T3 credential changed during connection setup');
    const socket = new URL('/ws', this.config.url); socket.protocol = socket.protocol === 'https:' ? 'wss:' : 'ws:';
    socket.searchParams.set('wsTicket', ticket.ticket);
    socket.searchParams.set(ORCHESTRATION_PROTOCOL_QUERY_PARAM, String(ORCHESTRATION_PROTOCOL));
    return socket.toString();
  }
  async dispatch(command: unknown) {
    return this.rpcCall({ type: 'dispatch', command });
  }
  /** True only when T3 answers that the thread does not exist and false when it can read it; any other answer throws. */
  async threadMissing(id: string): Promise<boolean> {
    try {
      z.object({ projection: z.object({ thread: z.object({ id: z.literal(id) }).passthrough() }).passthrough() }).parse(await this.request(`/api/orchestration/threads/${encodeURIComponent(id)}/bounded`));
      return false;
    } catch (error) {
      if (error instanceof T3HttpError && error.status === 404 && threadNotFoundSchema.safeParse(error.body).success) return true;
      throw error;
    }
  }
  /** Match T3's public interruptThreadTurn: resolve fresh work, hold the queue, or end runless watches. */
  async stop(id: string, beforeStop?: (projection: unknown) => Promise<void>) {
    const { projection } = z.object({ projection: z.object({
      thread: z.object({ id: z.literal(id), activeProviderThreadId: z.string().nullable(), pullRequests: z.array(z.object({
        host: z.string().min(1), repository: z.string().min(1), number: z.number().int().positive(), source: z.string(), watch: z.unknown().optional(),
      }).passthrough()).default([]) }).passthrough(),
      runs: z.array(z.object({ id: z.string().min(1), status: z.enum(['preparing', 'queued', 'starting', 'running', 'waiting', 'completed', 'interrupted', 'failed', 'cancelled', 'rolled_back']) }).passthrough()),
      providerThreads: z.array(z.object({ id: z.string(), pendingBackgroundTasks: z.array(z.object({ taskId: z.string() }).passthrough()).nullish() }).passthrough()),
      turnItems: z.array(z.object({ type: z.string(), status: z.string(), runId: z.string().nullish(), input: z.unknown().optional() }).passthrough()),
    }).passthrough() }).parse(await this.request(`/api/orchestration/threads/${encodeURIComponent(id)}/bounded`));
    const { thread, runs, providerThreads, turnItems } = projection;
    let run = runs.findLast(r => ['preparing', 'starting', 'running', 'waiting'].includes(r.status));
    if (!run) {
      const latest = runs.at(-1);
      const rolledBack = new Set(runs.filter(r => r.status === 'rolled_back').map(r => r.id));
      // The public client excludes persistent tools, abandoned items, and inactive provider rosters.
      const pending = providerThreads.some(p => (thread.activeProviderThreadId == null || p.id === thread.activeProviderThreadId) && p.pendingBackgroundTasks?.some(t => t.taskId.length > 0)) ||
        turnItems.some(item => ['command_execution', 'dynamic_tool', 'subagent'].includes(item.type) && ['pending', 'running', 'waiting'].includes(item.status) &&
          !(item.type === 'dynamic_tool' && item.input != null && typeof item.input === 'object' && !Array.isArray(item.input) && Reflect.get(item.input, 'persistent') === true) &&
          (item.runId == null || !rolledBack.has(item.runId)));
      if (latest && ['cancelled', 'completed', 'failed', 'interrupted', 'waiting'].includes(latest.status) && pending) run = latest;
    }
    if (beforeStop) {
      if (!run) throw new Error('No interruptible run owns the remaining background work');
      await beforeStop(projection);
    }
    if (run) {
      await this.dispatch({ type: 'run.interrupt', commandId: randomUUID(), threadId: id, runId: run.id, holdQueue: true });
      return;
    }
    for (const link of thread.pullRequests) {
      if (link.source === 'stack-dismissed' || link.watch === undefined) continue;
      await this.dispatch({ type: 'thread.pull-request.watch', commandId: randomUUID(), threadId: id, host: link.host, repository: link.repository, number: link.number, watching: false });
    }
  }
  // The bounded projection is authoritative for queued work that a settled shell can hide. Contents are never returned.
  async verifyIdle(thread: RuntimeRun, confirmedCommandStop = false) {
    const { projection: p } = z.object({ projection: cleanupProjection }).parse(await this.request(`/api/orchestration/threads/${encodeURIComponent(thread.id)}/bounded`));
    if (p.thread.id !== thread.id || p.thread.projectId !== thread.projectId || p.thread.worktreePath !== thread.worktreePath || p.thread.branch !== thread.branch) throw new Error('Bounded ownership differs from shell');
    // Confirmed normal-maintenance stops can leave historical command items. Force reviews never get this waiver.
    const final = ['completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'];
    if (p.runs.some(r => !final.includes(r.status)) || p.runtimeRequests.some(r => r.status === 'pending') ||
        p.turnItems.some(i => !final.includes(i.status) && i.type !== 'todo_list' && !(confirmedCommandStop && i.type === 'command_execution')) ||
        p.providerThreads.some(p => p.pendingBackgroundTasks?.length) || p.subagents.some(s => !final.includes(s.status))) throw new Error('Bounded thread has active, queued or pending work');
    if (p.messages.some(m => m.role === 'user' && Date.parse(m.createdAt) > Date.parse(thread.latestUserMessageAt ?? '1970-01-01'))) throw new Error('Thread resumed during inspection');
    return createHash('sha256').update(JSON.stringify(p)).digest('hex');
  }
  async stopCommands(thread: RuntimeRun, completedAt: number, userCompletedAt: number, beforeStop: () => Promise<void>) {
    await this.stop(thread.id, async raw => {
      const bounded = cleanupProjection.extend({ messages: z.array(z.object({ role: z.string(), createdAt: z.iso.datetime({ offset: true }) })) }).parse(raw);
      if (bounded.thread.id !== thread.id || bounded.thread.projectId !== thread.projectId || bounded.thread.worktreePath !== thread.worktreePath || bounded.thread.branch !== thread.branch) throw new Error('Bounded ownership differs from shell');
      // Persisted todo lists display the plan; their item status is not background execution.
      if (bounded.runs.some(r => !['completed', 'failed', 'interrupted', 'cancelled', 'rolled_back'].includes(r.status)) ||
          bounded.runtimeRequests.some(r => r.status === 'pending' || (r.resolvedAt && Date.parse(r.resolvedAt) > completedAt)) ||
          bounded.messages.some(m => m.role === 'user' && Date.parse(m.createdAt) > userCompletedAt) ||
          bounded.turnItems.some(i => !['completed', 'failed', 'cancelled', 'interrupted'].includes(i.status) && !['command_execution', 'todo_list'].includes(i.type)) ||
          bounded.providerThreads.some(p => p.pendingBackgroundTasks?.some(t => t.kind !== 'command')) ||
          bounded.subagents.some(a => !['completed', 'failed', 'cancelled', 'interrupted'].includes(a.status))) throw new Error('Bounded thread has new or non-command work');
      await beforeStop();
    });
  }
  async prepareRun(): Promise<PreparedRun> {
    const prepared = await this.prepareLaunch();
    return { check: prepared.check, close: prepared.close, prepare(input) {
      const command = { commandId: randomUUID(), threadId: input.id, projectId: input.projectId, title: input.title,
        modelSelection: input.model, runtimeMode: input.mode, interactionMode: 'default',
        workspaceStrategy: { type: 'worktree', baseRef: input.baseRef, branch: input.branch, startFromOrigin: true },
        initialMessage: { messageId: input.messageId, text: input.prompt, attachments: [] },
      };
      return { command, async launch() {
        const response = await prepared.launch(command);
        const receipt = launchReceipt.safeParse(response).data;
        return { id: receipt?.threadId ?? input.id, remoteRunId: receipt?.projection.runs.at(-1)?.id,
          branch: receipt?.projection.thread.branch ?? input.branch, worktreePath: receipt?.projection.thread.worktreePath ?? null };
      } };
    } };
  }
  async prepareLaunch() {
    if (this.persistent) this.authenticateRpc();
    const credentialStamp = this.readCredential().stamp;
    const rpc = this.persistent ? this.rpc : new T3Rpc(() => this.socketUrl());
    let connection: Awaited<ReturnType<T3Rpc['connect']>>;
    try { connection = await rpc.connect(); } catch (error) { if (!this.persistent) await rpc.close(); throw error; }
    const prepared = { call: (action: RpcAction) => rpc.call(action, connection) };
    return { check: () => { this.authenticateRpc(); if (this.readCredential().stamp !== credentialStamp || !connection.open || connection.retired || this.persistent && !rpc.isLive(connection.epoch)) throw new Error('T3 launch connection closed before submission'); }, launch: (input: unknown) => this.launch(input, prepared), close: () => this.persistent ? Promise.resolve() : rpc.close() };
  }
  async launch(input: unknown, prepared?: Pick<T3Rpc, 'call'>) {
    // Thread launch prepares the worktree and runs the project setup script; plain dispatch does not.
    return prepared ? prepared.call({ type: 'launch', input }) : this.rpcCall({ type: 'launch', input });
  }
  async terminals() {
    return z.object({ type: z.literal('snapshot'), terminals: z.array(z.object({
      threadId: z.string().min(1), terminalId: z.string().min(1), cwd: z.string(), worktreePath: z.string().nullable(),
      status: z.enum(['starting', 'running', 'exited', 'error']), pid: z.number().int().nullable(), hasRunningSubprocess: z.boolean(), label: z.string(), updatedAt: z.string(),
    }).passthrough()) }).passthrough().parse(await this.rpcCall({ type: 'terminals' })).terminals;
  }
  async closeTerminal(threadId: string, terminalId: string) {
    return this.rpcCall({ type: 'close-terminal', threadId, terminalId });
  }
  async providers(refreshInstance?: string): Promise<z.infer<typeof providerPayloadSchema>['providers']> {
    if (this.persistent) this.authenticateRpc();
    if (!refreshInstance && this.persistent && this.liveProviders) return structuredClone(this.providerView!.value);
    const key = refreshInstance ?? '*', after = readContext()?.startedAt ?? Date.now();
    let entry = this.providerSnapshots.get(key);
    if (!entry || entry.generation !== this.credentialGeneration || (refreshInstance ? entry.settled || entry.at < after : entry.settled && Date.now() - entry.at > 1000)) {
      const pending = this.readLifetime.run(() => this.readProviders(refreshInstance));
      entry = { generation: this.credentialGeneration, at: Date.now(), pending, settled: false }; this.providerSnapshots.set(key, entry);
      const owned = entry;
      void pending.then(() => {
        owned.settled = true;
        if (refreshInstance && owned.generation === this.credentialGeneration && this.providerSnapshots.get(key) === owned && (this.providerSnapshots.get('*')?.at ?? 0) <= owned.at) this.providerSnapshots.set('*', owned);
      }, () => { if (this.providerSnapshots.get(key) === owned) this.providerSnapshots.delete(key); });
    }
    const pending = entry.pending;
    const value = await readPhase('t3.providers', signal => waitFor(pending, signal));
    if (this.persistent) { this.authenticateRpc(); if (entry.generation !== this.credentialGeneration) return this.providers(refreshInstance); }
    return value;
  }
  // Follows every shell change until the signal aborts; onItem receives snapshots, markers, and change events.
  subscribeChanges(callback: (change: 'providers' | 'runs') => void, signal: AbortSignal, onError?: (error: unknown) => void) {
    const threadWork = new Map<string, string>();
    return this.subscribe(item => {
      if (signal.aborted) return;
      const kind = item && typeof item === 'object' && 'kind' in item ? String(item.kind) : '';
      if (kind === 'providers.updated') { callback('providers'); return; }
      if (kind === 'snapshot' || kind === 'synchronized') return;
      this.invalidateShell(true); // applyShell already incorporated this event in the live view.
      if (kind === 'thread.removed' && item && typeof item === 'object' && 'threadId' in item) threadWork.delete(String(item.threadId));
      if (kind === 'thread.updated' && item && typeof item === 'object' && 'thread' in item) {
        const thread = item.thread;
        if (thread && typeof thread === 'object' && 'id' in thread && typeof thread.id === 'string') {
          // Stream and visit counters change continuously without changing the work the scheduler sees.
          const { updatedAt, itemCount, visibleItemCount, latestVisibleMessage, lastVisitedAt, opens, ...work } = thread as Record<string, unknown>;
          const identity = JSON.stringify(work), previous = threadWork.get(thread.id);
          threadWork.set(thread.id, identity);
          if (previous === identity) return;
        }
      }
      callback('runs');
    }, signal, onError);
  }
  subscribe(onItem: (item: unknown) => void, signal: AbortSignal, onError?: (error: unknown) => void) {
    if (!this.persistent) return subscribeT3Shell(() => this.socketUrl(), onItem, signal, onError);
    if (this.streams) throw new Error('T3 streams already active');
    this.authenticateRpc(); this.projectionChanged = onItem;
    this.streams = Promise.all([
      this.rpc.follow('shell', (item, epoch) => { this.applyShell(item, epoch); onItem(item); }, epoch => { if (this.shellView?.epoch === epoch) this.shellView = undefined; }, signal, onError),
      this.rpc.follow('config', (item, epoch) => {
        if (!this.rpc.isLive(epoch)) return;
        const event = z.object({ type: z.string() }).passthrough().parse(item);
        const providers = event.type === 'snapshot' ? providerPayloadSchema.parse(event.config).providers : event.type === 'providerStatuses' ? providerPayloadSchema.parse(event.payload).providers : undefined;
        if (providers) {
          this.observeProviders(providers);
          const changed = JSON.stringify(this.providerView?.value) !== JSON.stringify(providers);
          this.providerView = { epoch, value: providers };
          this.notifyProviderWaiters();
          if (changed) { this.admissionCount++; onItem({ kind: 'providers.updated' }); }
        }
      }, epoch => { if (this.providerView?.epoch === epoch) { this.providerView = undefined; this.notifyProviderWaiters(); } }, signal, onError),
    ]).then(() => {});
    return this.streams;
  }
  private notifyProviderWaiters() {
    for (const wake of [...this.providerWaiters]) wake();
  }
  private waitForAsyncUsage(refreshInstance: string, requestedAt: number, previousCheckedAt: string | undefined, initial: Provider[]) {
    const signal = readContext()?.signal;
    const deadline = Date.now() + ASYNC_USAGE_WAIT_MS;
    const wait = (ms: number, listenStream: boolean) => new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const done = () => { clearTimeout(timer); this.providerWaiters.delete(done); signal?.removeEventListener('abort', onAbort); resolve(); };
      const onAbort = () => { clearTimeout(timer); this.providerWaiters.delete(done); reject(signal!.reason); };
      if (listenStream) this.providerWaiters.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(done, Math.max(0, ms));
    });
    const pollProviders = async (remaining: number): Promise<Provider[] | undefined> => {
      if (remaining <= 0) return undefined;
      const pollContext = new ReadContext();
      const onParentAbort = () => pollContext.controller.abort(signal!.reason);
      signal?.addEventListener('abort', onParentAbort, { once: true });
      if (signal?.aborted) onParentAbort();
      const timer = setTimeout(() => pollContext.controller.abort(new Error('Async quota poll deadline exceeded')), remaining);
      try {
        return providerPayloadSchema.parse(await pollContext.run(() => this.rpcCall({ type: 'provider' }))).providers;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (pollContext.controller.signal.aborted) return undefined;
        throw error;
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onParentAbort);
      }
    };
    return (async () => {
      let seed: Provider[] | undefined = initial;
      let latest: Provider[] = initial;
      for (;;) {
        const live = this.liveProviders;
        let providers: Provider[];
        if (live) {
          providers = this.providerView!.value;
          seed = undefined;
        } else if (seed && seed.length > 0) {
          providers = seed;
          seed = undefined;
        } else {
          const remaining = deadline - Date.now();
          if (remaining <= 0) return latest;
          const polled = await pollProviders(remaining);
          if (!polled) return latest;
          providers = polled;
        }
        latest = providers;
        if (isAsyncUsageSettled(providers, refreshInstance, requestedAt, previousCheckedAt)) return providers;
        if (signal?.aborted) throw signal.reason;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return latest;
        await wait(live ? remaining : Math.min(ASYNC_USAGE_POLL_MS, remaining), live);
        if (!live && deadline - Date.now() <= 0) return latest;
      }
    })();
  }
  private async readProviders(refreshInstance?: string) {
    const view = this.providerView;
    const driver = refreshInstance ? this.drivers.get(refreshInstance) : undefined;
    const seenUsage = refreshInstance ? this.observedUsage.get(refreshInstance) : undefined;
    const previousCheckedAt = typeof seenUsage === 'string' ? seenUsage : undefined;
    // Only Claude caches its capability/usage probe behind refreshModels. Antigravity throttles
    // ordinary refreshes for 5 minutes and only clears its cooldown on limitsOnly + fresh (except
    // when usageLimits has never been populated yet, which T3's canRefreshUsage skips).
    const invalidate = !!refreshInstance && driver === 'claudeAgent';
    const limitsOnly = !!refreshInstance && driver === 'antigravity' && seenUsage !== null;
    const requestedAt = Date.now();
    const data = providerPayloadSchema.parse(await this.rpcCall({
      type: 'provider',
      ...(refreshInstance ? { refreshInstance, ...(invalidate ? { invalidate: true } : {}), ...(limitsOnly ? { limitsOnly: true, fresh: true } : {}) } : {}),
    }));
    let providers = data.providers;
    if (refreshInstance && ((limitsOnly && providers.length === 0) || (driver === 'antigravity' && !isAsyncUsageSettled(providers, refreshInstance, requestedAt, previousCheckedAt)))) {
      providers = await this.waitForAsyncUsage(refreshInstance, requestedAt, previousCheckedAt, providers);
    }
    this.observeProviders(providers);
    if (refreshInstance && view && this.providerView === view && this.rpc.isLive(view.epoch)) {
      if (JSON.stringify(view.value) !== JSON.stringify(providers)) this.admissionCount++;
      this.providerView = { epoch: view.epoch, value: providers };
    }
    return providers;
  }
  private observeProviders(providers: Provider[]) {
    for (const provider of providers) { this.drivers.set(provider.instanceId, provider.driver); this.observedUsage.set(provider.instanceId, provider.usageLimits?.checkedAt ?? null); this.retainQuota(provider); }
  }
  // Keep the newest well-formed reading per instance and account. Absent, unavailable, malformed,
  // future-dated or older readings never replace it; a newer restrictive one does.
  private retainQuota(provider: Provider) {
    const limits = provider.usageLimits, checked = Date.parse(limits?.checkedAt ?? '');
    if (!limits || limits.unavailable || !limits.windows.length || limits.windows.some(w => !(w.usedPercent >= 0 && w.usedPercent <= 100)) || !Number.isFinite(checked) || checked > Date.now() + 60_000) return;
    const kept = this.keptQuota(provider);
    if (kept && Date.parse(kept.usageLimits!.checkedAt) > checked) return;
    this.quotaReadings.set(provider.instanceId, { generation: this.credentialGeneration, provider: structuredClone(provider) });
  }
  /** The newest retained reading for this provider's current credential and account, keeping its original capture time. */
  retainedQuota(current: Provider): Provider | undefined {
    this.retainQuota(current);
    const kept = this.keptQuota(current);
    return kept && structuredClone(kept);
  }
  private keptQuota(current: Provider) {
    const kept = this.quotaReadings.get(current.instanceId);
    return kept && kept.generation === this.credentialGeneration && account(kept.provider) === account(current) ? kept.provider : undefined;
  }
  async provider(instanceId: string, refresh = false) {
    const provider = (await this.providers(refresh ? instanceId : undefined)).find(p => p.instanceId === instanceId);
    if (!provider) throw new Error(`T3 provider ${instanceId} not found`);
    return provider;
  }
}

