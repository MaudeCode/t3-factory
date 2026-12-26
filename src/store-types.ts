import type { CleanupReasonCode, HoldCode } from '../web/lib/format.js';
import type { ModelSelection, OverrideLimits, DispatchProvider } from './config.ts';
import type { Difficulty } from './policy.ts';

export const jobKinds = ['ticket', 'discovery', 'upstream', 'repair', 'reconcile'] as const;
export interface Job {
  historyOnly?: boolean;
  sourceIdentity?: { backend: 'kaneo'; projectId: string; taskId: string | null; ticketKey: string | null };
  requestId?: string;
  id: string; kind: typeof jobKinds[number]; projectId: string; taskId: string | null;
  // An upstream review covers base..candidate of one watched repository; the commits are those the scheduler verified forward.
  upstream?: { name: string; repo: string; base: string; candidate: string; baseCommit?: string; candidateCommit?: string };
  // A repair covers one failed run of a watched workflow; its report fills in the failed jobs it repaired and those it did not.
  repair?: { workflow: string; runId: number; runUrl: string; sha: string; failedJobs: string[]; repaired?: string[]; unrepaired?: string[] };
  // A reconcile records the launch refusal and any earlier work the scheduler found.
  reconcile?: ReconcileEvidence & { title: string; reason: string; investigateState?: true };
  ticketKey: string | null; threadId: string; messageId: string; createdAt: string;
  // The ticket's title when the run started, so a run list can say what each run is for.
  title?: string;
  state: 'dispatching' | 'running' | 'waiting' | 'complete' | 'dismissed'; reason: string;
  // The launch command lives in job_commands: only a read by ID (`Store.job`) returns it. `branch` is the worktree branch it assigned.
  lastPersonalActivity: string | null; reportPath: string; command?: unknown; branch?: string;
  // The secret a run sends with mark_phase. Saved to job_phase_keys, never with the job: no read returns it, and the run prompt is its only carrier.
  phaseKey?: string;
  // A published user-feedback outcome points at this ticket when the run started; its prompt refuses a skip release note.
  feedbackTarget?: true;
  // The hold the owner answered to start this run, and the answer.
  holdAnswer?: { reason: string | null; text: string };
  lastExecutionAt?: string;
  // When reconciliation last saw the job resume from waiting; an awaiting-human report written earlier has been answered.
  resumedAt?: string;
  reportMissing?: true;
  // The paused workspace is fixed even as the display snapshot follows the thread.
  authWait?: { turnId: string; holdId: string } & Pick<NonNullable<Job['thread']>, 'branch' | 'worktreePath'>;
  authResumeAttempted?: true;
  automationMessageIds?: string[];
  dismissedAt?: string;
  dismissedHead?: string;
  dismissedBranch?: string;
  dismissedWorktreePath?: string;
  modelSelection?: ModelSelection;
  providerDriver?: string;
  modelReason?: string;
  difficulty?: Difficulty;
  labels?: string[];
  priority?: string;
  prUrls: string[]; completedAt: string | null;
  // Snapshot of the T3 thread from the last reconcile, for the web app.
  thread?: { title: string; status: string; branch: string | null; worktreePath: string | null; updatedAt: string; pending: string | null; pendingId?: string; pendingAt?: string; background: string[] };
  // A persisted request is never retried until T3 confirms its command roster is empty.
  commandStop?: { status: 'requested' | 'uncertain' | 'confirmed'; requestedAt: string; confirmedAt?: string; error?: string };
  workspaceCleanup?: { path: string; branch: string; head: string };
  workspaceCleanedAt?: string;
  workspaceCleanupError?: string;
  // Why, for programs. It means nothing once the error is cleared, and jobs saved before codes have none.
  workspaceCleanupCode?: CleanupReasonCode;
  workspaceCleanupBlockedAt?: string;
  workspaceCleanupAttemptedAt?: string;
}

// The earlier work that holds a ticket back: T3 threads that reference it, Git refs that name it, and whether an open PR mentions it.
export interface ReconcileEvidence { threads: string[]; refs: string[]; openPR: boolean }
// Plans saved before the scheduler wrote codes have only the sentence.
export interface TicketLaunchBlock { reason: string; code?: HoldCode; slot?: string; conflict?: 'artifacts'; evidence?: ReconcileEvidence }
// A chain: the unfinished tickets that must finish before a target ticket, run in priority order as they unblock.
// An Epic plan has no target: its tickets are the Epic's unfinished members and their blockers, re-read on every pass.
export interface PlanTicket {
  id: string; key: string; title: string; projectId: string; status: string; priority: string; createdAt: string;
  difficulty?: Difficulty; automationReady?: boolean; labels?: string[]; labelRank?: number; runnable: boolean; blockedBy: string[]; done: boolean; note?: string; noteHold?: { code: HoldCode; slot?: string };
  outside?: boolean; hold?: string; launchBlock?: TicketLaunchBlock; umbrella?: boolean; readiness?: { ready: boolean; reasons: { code: string; message: string }[] };
}
export interface Plan { queued?: boolean; agent?: true; requestId?: string; id: string; createdAt: string; target?: PlanTicket; epic?: { id: string; title: string; restrictedCount?: number; error?: string }; tickets: PlanTicket[]; dismissed?: string[]; model: string; provider?: DispatchProvider; overrideLimits: OverrideLimits; state: 'active' | 'done' | 'cancelled'; finishedAt?: string }

export interface FactoryEvent { id: number; time: string; kind: string; jobId: string | null; text: string; data: Record<string, unknown> }
// A ticket that a T3 session reported creating, with every session and message that reported it.
export interface SessionSource { threadId: string; messageId: string; projectId: string; title: string; at: string }
export interface SessionTicket {
  archived?: boolean;
  // Hidden while Kanvil cannot resolve the identity; retain history and retry in case access returns.
  missing?: boolean;
  taskId: string; projectId: string; key: string; number: number; title: string; priority: string; status: string; labels: string[]; createdAt: string;
  difficulty?: 'low' | 'med' | 'high' | null; automationReady?: boolean; holdReason?: string | null;
  // The Epic the ticket belongs to, so the Queue can hide Epic members by default.
  epicId?: string | null;
  // `refreshedAt` is the last successful tracker read; `refreshAfter` is when the next read is due, later after a failure.
  firstSeenAt: string; refreshedAt: string; refreshAfter?: string; refreshError?: string; sources: SessionSource[];
  // Tombstones: a dismissed or consumed entry never returns to the list, whatever a rescan or refresh finds.
  dismissedAt?: string; consumed?: { jobId: string; at: string };
}
// A ticket reference from a session message or Kanvil tool call, waiting for the tracker to confirm it.
export interface SessionRef { kind: 'key' | 'task' | 'legacy-task' | 'tool'; value: string; messageId: string; at: string; attempts: number; error?: string; retryAfter?: string }
// Scan progress through one session's conversation. `lastOrdinal` is the newest turn item fully processed;
// `backfill` is an unfinished walk back through older history pages toward that mark.
export interface SessionThread {
  id: string; projectId: string; title: string; createdAt: string; updatedAt?: string; lastOrdinal?: number;
  reportVersion?: number;
  backfill?: { cursor: string; updatedAt: string; top: number }; pending: SessionRef[];
  // Undefined until the session's own history has established whether it launches a release review.
  upstreamReview?: boolean;
  // A failed read leaves progress untouched and waits for this deadline before the session is read again.
  retryAfter?: string; error?: string;
}

export type Decision = { reason: string; at: string } & Record<string, unknown>;
export type DecisionOrigin = { workKind: 'tickets' | 'upstream' | 'chains'; providerDriver?: string; manual?: boolean };
export type CheckDecision = Decision & { origin?: DecisionOrigin & { sequence: number; startedAt: string }; checks?: Record<string, CheckDecision> };
/** Dispatches recorded on one provider instance: how many, and the newest one's `createdAt` in epoch milliseconds. */
export type Reservations = { count: number; lastCreatedAt?: number };

export interface CleanupAction {
  id: string; input: unknown; operator: string; requestedAt: string; updatedAt: string;
  state: 'requested' | 'confirmed' | 'failed' | 'uncertain' | 'pending';
  targets: { projectId: string; path: string }[]; reason: string; reviewId?: string;
  outcomes: { path: string; state: string; message: string; code?: CleanupReasonCode; physicalRemoval?: boolean; freeSpaceChange?: number | null }[];
  overridden?: string[]; identity?: string;
}

export type Operation = {
  id: string; input: unknown; state: 'running' | 'done' | 'failed' | 'pending' | 'uncertain'; createdAt: string;
  result?: { code: number; data: any };
  command?: Record<string, unknown>;
  progress?: { phase: 'queued' | 'checking' | 'launching'; stage: string; acceptedAt: string; updatedAt: string; deadlineAt: string; controlReceivedAt?: string; schedulerAcceptedAt?: string; jobId?: string; threadId?: string; planId?: string };
};
