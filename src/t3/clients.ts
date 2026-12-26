import { readFileSync, statSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.ts';
import type { PreparedRun, Runtime, RuntimeRun } from '../runtime.ts';
import { callT3Rpc, subscribeT3Shell, T3Rpc, type RpcAction } from './rpc.ts';
import { ReadContext, readContext, waitFor, readPhase } from '../read-context.ts';
import { cleanupError } from '../workspace.ts';
import { immutableProjection } from '../read-cache.ts';
import { ShellProjection, projectSnapshot } from './shell-projection.ts';
import { ConversationReader, projectConversationItem, projectToolCall, parseTurnItem } from './conversation.ts';

export type { Session, TurnItem } from './conversation.ts';

/** T3 orchestration protocol this client speaks; T3 rejects other versions. */
export const ORCHESTRATION_PROTOCOL = 2;
const ORCHESTRATION_PROTOCOL_HEADER = 'x-t3-orchestration-protocol', ORCHESTRATION_PROTOCOL_QUERY_PARAM = 'orchestrationProtocol';

const providerPayloadSchema = z.object({ providers: z.array(z.object({
      instanceId: z.string(), driver: z.string(), status: z.string(), installed: z.boolean(), enabled: z.boolean(),
      auth: z.object({ status: z.string().optional() }).passthrough().optional(), checkedAt: z.string().optional(),
      models: z.array(z.object({ slug: z.string(), aliases: z.array(z.string()).optional() }).passthrough()),
      usageLimits: z.object({ checkedAt: z.string(), unavailable: z.unknown().optional(), windows: z.array(z.object({
        id: z.string(), usedPercent: z.number(), resetsAt: z.string().optional(), windowDurationMins: z.number().optional(),
      }).passthrough()) }).passthrough().optional(),
    }).passthrough()) });
type Provider = z.infer<typeof providerPayloadSchema>['providers'][number];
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
  private readonly providerSnapshots = new Map<string, { generation: number; at: number; pending: ReturnType<T3['readProviders']>; settled: boolean }>();
  private linkEnvironment?: Promise<string>;
  private credentialCheckAt = 0;
  private credential?: { stamp: string; token: string; expiresAt?: string };
  private readonly rpc: T3Rpc;
  private readonly persistent: boolean;
  private readonly readLifetime = new ReadContext();
  private readonly projection: ShellProjection;
  private readonly history: ConversationReader;
  private providerView?: { epoch: number; value: z.infer<typeof providerPayloadSchema>['providers'] };
  private streams?: Promise<void>;
  private connectionCredentialStamp?: string;
  private credentialGeneration = 0;
  private readonly drivers = new Map<string, string>();
  private readonly observedUsage = new Map<string, string | null>();
  private readonly quotaReadings = new Map<string, { generation: number; provider: Provider }>();
  private readonly providerWaiters = new Set<() => void>();
  /** The service's quota recovery owner: false when a refresh failed or a retained reading served, true after a fresh forced read. */
  onQuota?: (instanceId: string, healthy: boolean) => void;
  constructor(config: Omit<Config['runtime'], 'kind'>, options: { persistent?: boolean } = {}) {
    this.config = config; this.persistent = !!options.persistent; this.rpc = new T3Rpc(() => this.socketUrl());
    const reads = {
      persistent: this.persistent,
      lifetime: this.readLifetime,
      request: (path: string) => this.request(path),
      authenticate: (verify = true) => { this.authenticateRpc(verify); return this.credentialGeneration; },
      isLive: (epoch: number) => this.rpc.isLive(epoch),
    };
    this.projection = new ShellProjection(reads);
    this.history = new ConversationReader(reads, this.projection);
  }
  // Coalesce metadata checks for projection reads. Requests and launch fences always verify on disk.
  private readCredential(verify = true) {
    if (verify || !this.credential || performance.now() >= this.credentialCheckAt) {
      this.credentialCheckAt = 0;
      const stat = statSync(this.config.credentialFile), stamp = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      if (this.credential?.stamp !== stamp) this.credential = { ...z.object({ token: z.string().min(1), expiresAt: z.string().optional() }).passthrough().parse(JSON.parse(readFileSync(this.config.credentialFile, 'utf8'))), stamp };
      this.credentialCheckAt = performance.now() + 250;
    }
    if (this.credential.expiresAt && Date.parse(this.credential.expiresAt) <= Date.now()) throw new Error('T3 scheduler credential expired');
    return this.credential;
  }
  private authenticateRpc(verify = false) {
    const stamp = this.readCredential(verify).stamp;
    if (this.connectionCredentialStamp && this.connectionCredentialStamp !== stamp) {
      this.credentialGeneration++;
      this.projection.reset();
      this.providerView = undefined;
      this.providerSnapshots.clear();
      this.observedUsage.clear();
      this.notifyProviderWaiters();
      this.rpc.reset();
    }
    this.connectionCredentialStamp = stamp;
    return stamp;
  }
  private rpcCall(action: RpcAction) { if (this.persistent) this.authenticateRpc(true); return this.persistent ? this.rpc.call(action) : this.socketUrl().then(url => callT3Rpc(url, action)); }
  async close() { this.readLifetime.controller.abort(new Error('T3 client closed')); this.notifyProviderWaiters(); await this.rpc.close(); await Promise.allSettled([this.streams, this.projection.pendingProbe]); }
  get liveProviders() { if (!this.persistent) return false; this.authenticateRpc(); return !!this.providerView && this.rpc.isLive(this.providerView.epoch); }
  peekProvider(instanceId: string) { return this.liveProviders ? this.providerView!.value.find(provider => provider.instanceId === instanceId) : undefined; }
  invalidateShell(applied = false) { this.projection.invalidateShell(applied); }
  /** Changes when a live shell or provider field admission reads changes, not on every streamed event; undefined unless both views are live. */
  admissionRevision() { return this.liveProviders ? this.projection.admissionRevision() : undefined; }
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
    this.linkEnvironment ??= this.environment().then(({ environmentId }) => {
      if (!environmentId) throw new Error('T3 did not report its environment ID');
      return environmentId;
    }).catch(error => { this.linkEnvironment = undefined; throw error; });
    const environmentId = await this.linkEnvironment;
    return `t3code://threads/${encodeURIComponent(environmentId)}/${encodeURIComponent(id)}`;
  }
  get autonomousRunIds() { return this.config?.autonomousThreadIds; }
  async snapshot(includeArchived = false, fresh = false) {
    return projectSnapshot(await this.shell(includeArchived, fresh));
  }
  async inventorySnapshot() { return this.projection.inventorySnapshot() ?? this.snapshot(true, true); }
  peekSnapshot() {
    const shell = this.peekShell();
    return shell && projectSnapshot(shell);
  }
  projects() { return this.projection.projects(); }
  runLink(id: string) { return this.threadLink(id); }
  runMissing(id: string) { return this.threadMissing(id); }
  async resume(threadId: string, messageId: string) {
    await this.dispatch({ type: 'message.dispatch', commandId: randomUUID(), threadId, messageId,
      createdBy: 'agent', creationSource: 'server', attachments: [], dispatchMode: { type: 'start_immediately' },
      text: 'Forge detected restored provider sign-in. Continue the same assigned job in this thread. Preserve all holds, approval requirements and ownership checks.' });
  }
  async settleRun({ id, updatedAt }: RuntimeRun) {
    await this.dispatch({ type: 'thread.auto-settle', commandId: randomUUID(), threadId: id, snapshotAt: updatedAt });
  }
  detachWorkspace({ id, worktreePath }: Pick<RuntimeRun, 'id' | 'worktreePath'>) {
    return this.dispatch({ type: 'thread.metadata.update', commandId: randomUUID(), threadId: id, expectedWorktreePath: worktreePath, worktreePath: null, branch: null });
  }

  shell(includeArchived = false, fresh = false) { return this.projection.shell(includeArchived, fresh); }
  peekShell() { return this.projection.peekShell(); }
  detail(id: string) { return this.history.detail(id); }
  shellRevision() { return this.projection.shellRevision(); }
  sessions() { return this.history.sessions(() => this.shell()); }
  conversation(id: string, cursor?: string) { return this.history.conversation(id, cursor); }
  /** One full turn item; snapshots and history pages omit tool output. */
  async turnItem(threadId: string, itemId: string) {
    return parseTurnItem(await this.rpcCall({ type: 'turn-item', threadId, itemId }));
  }
  async readConversation(id: string, cursor?: string) {
    const page = await this.conversation(id, cursor);
    return { ...page, items: page.items.map(projectConversationItem) };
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
    if (p.messages.some(m => m.role === 'user' && Date.parse(m.createdAt) > Date.parse(thread.latestUserMessageAt ?? '1970-01-01'))) throw cleanupError('resumed', 'Thread resumed during inspection');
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
        group: input.group,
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
    const credentialStamp = this.authenticateRpc(true);
    const rpc = this.persistent ? this.rpc : new T3Rpc(() => this.socketUrl());
    let connection: Awaited<ReturnType<T3Rpc['connect']>>;
    try { connection = await rpc.connect(); } catch (error) { if (!this.persistent) await rpc.close(); throw error; }
    const prepared = { call: (action: RpcAction) => rpc.call(action, connection) };
    return { check: () => { if (this.authenticateRpc(true) !== credentialStamp || !connection.open || connection.retired || this.persistent && !rpc.isLive(connection.epoch)) throw new Error('T3 launch connection closed before submission'); }, launch: (input: unknown) => this.launch(input, prepared), close: () => this.persistent ? Promise.resolve() : rpc.close() };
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
    if (!refreshInstance && this.persistent && this.liveProviders) return this.providerView!.value;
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
    if (this.persistent) { this.authenticateRpc(true); if (entry.generation !== this.credentialGeneration) return this.providers(refreshInstance); }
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
    this.authenticateRpc(); this.projection.onChange = onItem;
    this.streams = Promise.all([
      this.rpc.follow('shell', (item, epoch) => { this.projection.applyShell(item, epoch); onItem(item); }, epoch => this.projection.disconnected(epoch), signal, onError),
      this.rpc.follow('config', (item, epoch) => {
        if (!this.rpc.isLive(epoch)) return;
        const event = z.object({ type: z.string() }).passthrough().parse(item);
        const providers = event.type === 'snapshot' ? providerPayloadSchema.parse(event.config).providers : event.type === 'providerStatuses' ? providerPayloadSchema.parse(event.payload).providers : undefined;
        if (providers) {
          this.observeProviders(providers);
          const changed = JSON.stringify(this.providerView?.value) !== JSON.stringify(providers);
          this.providerView = { epoch, value: providers };
          this.notifyProviderWaiters();
          if (changed) { this.projection.providersChanged(); onItem({ kind: 'providers.updated' }); }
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
    if (refreshInstance && providers.length > 0 && view && this.providerView === view && this.rpc.isLive(view.epoch)) {
      if (JSON.stringify(view.value) !== JSON.stringify(providers)) this.projection.providersChanged();
      this.providerView = { epoch: view.epoch, value: providers };
    }
    return providers;
  }
  private observeProviders(providers: Provider[]) {
    immutableProjection(providers);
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

