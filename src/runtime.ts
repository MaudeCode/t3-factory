import type { Config, ModelSelection } from './config.ts';

export const DEFAULT_MONITORING_TIMEOUT_MINUTES = 30;
export type RunPhase = 'executing' | 'waiting-on-human' | 'settled' | 'orphaned';

export interface RuntimeRun {
  id: string;
  projectId: string;
  title: string;
  providerInstanceId: string;
  branch: string | null;
  worktreePath: string | null;
  updatedAt: string;
  latestUserMessageAt: string | null;
  turnFailed?: boolean;
  authFailure?: boolean;
  resumeBlocked?: boolean;
  latestTurnStartedAt?: string | null;
  latestTurnId?: string | null;
  latestRunCompletedAt?: string | null;
  archivedAt: string | null;
  /** Runtime's presentation label. Control decisions use the phase and work facts below. */
  status: string;
  pendingInput: { kind: string; id?: string; createdAt: string } | null;
  backgroundWork: readonly { id: string; kind: string; childRunId?: string }[];
  modelProviderId: string;
  pullRequests: readonly { url: string; source: string; watching: boolean; headSha?: string; checkRevision?: string }[];
  isSubagent: boolean;
  subagentOf: string | null;
  parent: { id?: string | null; relationship?: string | null } | null;
  settlement: 'settled' | 'active' | null;
  autoSettleAllowed: boolean;
  hasActiveRun: boolean;
  hasQueuedWork: boolean;
  orphaned: boolean;
  phase(timeoutMinutes?: number, includeMonitoring?: boolean): RunPhase;
  stalledMonitor(timeoutMinutes: number): boolean;
  waitingForCommands(timeoutMinutes: number): boolean;
  providerExecuting(timeoutMinutes: number, runs: ReadonlyMap<string, RuntimeRun>, seen?: Set<string>): boolean;
  revision(): string;
}

export interface RuntimeProject { id: string; title: string; workspaceRoot: string }
export interface RuntimeSnapshot { runs: readonly RuntimeRun[]; projects: readonly RuntimeProject[] }
export interface RuntimeSession { id: string; projectId: string; title: string; createdAt: string; updatedAt: string }
export interface RuntimeToolCall {
  state: 'pending' | 'completed' | 'other';
  name?: string | null;
  server?: string;
  output?: unknown;
}
export interface ConversationItem {
  id: string; type: string; ordinal: number; startedAt: string; updatedAt?: string | null; completedAt?: string | null;
  // The turn (T3 run) the item belongs to.
  runId?: string | null; messageId?: string | null;
  commandCompletion?: { input: string; sourceRunId?: string; exitCode?: number };
  role?: 'user' | 'assistant'; text?: string | null; tool?: RuntimeToolCall; command?: { input: string; exitCode?: number | null };
}
export interface RuntimeProvider {
  instanceId: string; driver: string; status: string; installed: boolean; enabled: boolean;
  models: { slug: string; aliases?: string[]; [key: string]: unknown }[];
  auth?: { status?: string }; checkedAt?: string;
  usageLimits?: { checkedAt: string; unavailable?: unknown; windows: { id: string; usedPercent: number; resetsAt?: string; windowDurationMins?: number }[] };
  [key: string]: unknown;
}
export interface RuntimeTerminal {
  threadId: string; terminalId: string; cwd: string; worktreePath: string | null;
  status: 'starting' | 'running' | 'exited' | 'error'; pid: number | null; hasRunningSubprocess: boolean; label: string; updatedAt: string;
}
export interface RunLaunch {
  id: string; projectId: string; title: string; model: ModelSelection; mode: Config['runtimeMode'];
  branch: string; baseRef: string; messageId: string; prompt: string;
  /** The T3 thread group the new thread starts in; T3 ignores it while Thread groups is off. */
  group: { id: string; name: string };
}
export interface LaunchReceipt { id: string; remoteRunId?: string; branch: string; worktreePath: string | null }
export interface PreparedRun {
  check(): void;
  prepare(input: RunLaunch): { command: unknown; launch(): Promise<LaunchReceipt> };
  close(): Promise<void>;
}

export interface Runtime {
  snapshot(includeArchived?: boolean, fresh?: boolean): Promise<RuntimeSnapshot>;
  /** Observational only. Ownership checks always use snapshot. */
  inventorySnapshot(): Promise<RuntimeSnapshot>;
  peekSnapshot(): RuntimeSnapshot | undefined;
  /** Unlike admission, session collection needs every history update, including archived threads. */
  shellRevision?(): string | undefined;
  admissionRevision(): string | undefined;
  subscribeChanges(callback: (change: 'providers' | 'runs') => void, signal: AbortSignal, onError?: (error: unknown) => void): Promise<void>;
  close(): Promise<void>;
  prepareRun(): Promise<PreparedRun>;
  stop(id: string): Promise<void>;
  runMissing(id: string): Promise<boolean>;
  runLink(id: string): Promise<string>;
  wakeRun?(id: string, key: string, text: string): Promise<void>;
  settleRun(run: RuntimeRun): Promise<void>;
  detachWorkspace(run: Pick<RuntimeRun, 'id' | 'worktreePath'>): Promise<unknown>;
  verifyIdle(run: RuntimeRun, confirmedCommandStop?: boolean): Promise<string>;
  stopCommands(run: RuntimeRun, completedAt: number, userCompletedAt: number, beforeStop: () => Promise<void>): Promise<void>;
  terminals(): Promise<RuntimeTerminal[]>;
  closeTerminal(id: string, terminalId: string): Promise<unknown>;
  projects(): Promise<RuntimeProject[]>;
  providers(): Promise<RuntimeProvider[]>;
  /** Presence of this quota read means allowance is required. An unavailable reading never opts out. */
  provider?(instanceId: string, refresh?: boolean): Promise<RuntimeProvider>;
  peekProvider?(instanceId: string): RuntimeProvider | undefined;
  retainedQuota?(provider: RuntimeProvider): RuntimeProvider | undefined;
  onQuota?: (instanceId: string, healthy: boolean) => void;
  readonly autonomousRunIds?: readonly string[];
  detail(id: string): Promise<{ messages: { id: string; role: string; text: string; createdAt: string }[]; responses: { createdAt: string }[] }>;
  sessions(): Promise<RuntimeSession[]>;
  readConversation(id: string, cursor?: string): Promise<{ items: ConversationItem[]; cursor: string | null; more: boolean }>;
  readToolCall(id: string, itemId: string): Promise<RuntimeToolCall | undefined>;
}
