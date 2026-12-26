import { CLOSE_REASONS, DIFFICULTIES, optionValues, PRIORITIES } from '../web/lib/format.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { backgroundRead } from './read-context.ts';
import type { Project } from './config.ts';

// The ticket tracker boundary. Scheduling, the service, triage and session tickets use only these types; a tracker client
// (src/kanvil.ts) maps its own records to `Ticket` and implements `Tracker`. src/trackers.ts opens the configured one.

const readinessSchema = z.object({ ready: z.boolean(), reasons: z.array(z.object({ code: z.string(), message: z.string(), ticketId: z.string().optional() })) });
/** A ticket as scheduling decides on it. A tracker without native readiness, claims or versions leaves those fields out. */
export const ticketSchema = z.object({
  id: z.string(), projectId: z.string(), title: z.string(), number: z.number(), key: z.string().optional(),
  description: z.string().nullable().optional(), acceptanceCriteria: z.string().nullable().optional(), priority: z.enum(optionValues(PRIORITIES)),
  status: z.string(), createdAt: z.string(), labels: z.array(z.object({ name: z.string() }).passthrough()).optional(),
  difficulty: z.enum(optionValues(DIFFICULTIES)).nullable().optional(), automationReady: z.boolean().optional(),
  holdReason: z.string().nullable().optional(), archived: z.boolean().optional(), parentId: z.string().nullable().optional(),
  readiness: readinessSchema.optional(),
  version: z.number().int().positive().optional(),
  kind: z.string().optional(), scopes: z.array(z.string()).optional(), updatedAt: z.string().optional(),
  epicId: z.string().nullable().optional(),
  // Ownership, present on a fresh single-ticket read from a tracker with claims.
  claimRequired: z.boolean().optional(),
  claim: z.object({ id: z.string(), workerId: z.string(), createdAt: z.string(), expiresAt: z.string() }).passthrough().nullable().optional(),
}).passthrough();
export type Ticket = z.infer<typeof ticketSchema>;
export const relationsSchema = z.array(z.object({ sourceTaskId: z.string(), targetTaskId: z.string(), relationType: z.enum(['blocks', 'subtask', 'related']) }).passthrough());
export type TicketRelation = z.infer<typeof relationsSchema>[number];
// Workspace Epic changes are not part of the project feed. Expire the inventory with the tracker reading.
export const EPIC_READ_MS = 60_000;
export interface Epic {
  id: string; workspaceId: string; title: string; archived: boolean; description: string; acceptanceCriteria: string;
  status: string; priority: Ticket['priority']; assigneeId: string | null;
}
export interface TrackerProject { id: string; workspaceId: string; name: string; key: string; slug: string; description?: string; quarantined?: boolean }
export interface TrackerColumn { slug: string; name: string; isFinal: boolean; position: number }
/** A change the push feed reports; `ticketId` is null for project-level changes and stream (dis)connection. */
export interface TrackerChange { id: string; projectId: string; ticketId: string | null; type: string; data?: Record<string, unknown> }
/** The tracker answered that the ticket, project or Epic does not exist or is not visible. */
export class TicketNotFound extends Error {}

// A write's requestId from its intent, so a retry after an uncertain response replays it instead of applying it twice.
export function stableRequestId(seed: string) {
  const h = createHash('sha256').update(seed).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/**
 * A push change feed and the live projection it keeps. Without one, `realtime` and `synchronized` read as absent:
 * the service wakes on its `pollSeconds` timer, every read goes to the tracker, final dispatch validation re-reads
 * instead of comparing generations, and triage (which works from the projection) waits.
 */
export interface ChangeFeed {
  subscribe(onChange: (change?: TrackerChange) => void, signal: AbortSignal, onError?: (error: unknown) => void): Promise<void>;
  /** A subscription is running. */
  readonly realtime: boolean;
  /** The feed is connected, so every ticket change moves `revision`. */
  readonly synchronized: boolean;
  readonly revision: number;
  /** Moves with every ticket event and every reconnect: a reading built from the projection holds until it moves. */
  readonly readingKey: string;
  generations(): object;
  unchanged(before: object, projects: Iterable<string>, tickets?: Iterable<string>): boolean;
  projectSynchronized(projectId: string): boolean;
  ensureProjectStream(projectId: string): Promise<void>;
  /** The live projection only: no request, and undefined while it is unsettled. */
  cachedTickets(projectId: string): readonly Ticket[] | undefined;
}
/** Worker claims with expiry. Without them, returning a ticket to ready is a plain status write. */
export interface Claims {
  recoverClaim(projectId: string, ticketId: string, input: { claimId?: string; reason: string; reschedule: true; expectedVersion: number | undefined }, requestId: string): Promise<unknown>;
}
/** Workspace Epics. Without them, a tracker has no Epics: Epic starts find none and no member is held for one. */
export interface Epics {
  epics(fresh?: boolean): Promise<Epic[]>;
  epic(epicId: string): Promise<{ epic: Epic; comments: { id: string; actorId: string; body: string; createdAt: string }[]; members: { userId: string; name: string }[] }>;
  epicTickets(epicId: string, fresh?: boolean): Promise<{ tickets: Ticket[]; restrictedCount: number }>;
}
export const closeReasons = optionValues(CLOSE_REASONS);
export type CloseReason = typeof closeReasons[number];
// The only facts the optional feedback writer accepts. A null decision clears the association.
export type FeedbackOutcome = { disposition: 'promoted' | 'confirmed_duplicate'; targetId: string }
  | { disposition: 'closed'; reason: CloseReason } | null;

/**
 * The tracker surface Forge uses. A capability a tracker lacks is absent (`ChangeFeed`, `Claims`, `Epics`); optimistic
 * versions are optional per ticket: a ticket without `version` is written with no expected version.
 */
export interface Tracker extends Partial<ChangeFeed>, Partial<Claims>, Partial<Epics> {
  /** The tracker's display name, for pickers and messages. */
  readonly name: string;
  readonly catalogKey?: string;
  connect(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
  workspaces(): Promise<{ id: string; name: string }[]>;
  project(projectId: string): Promise<TrackerProject>;
  projects(all?: boolean): Promise<TrackerProject[]>;
  columns(projectId: string): Promise<TrackerColumn[]>;
  labels(projects?: { id: string }[]): Promise<string[]>;
  task(id: string, projectId?: string, cached?: boolean): Promise<Ticket>;
  tasks(projectId: string, statuses?: string[], includeArchived?: boolean): Promise<Ticket[]>;
  /** Exact phrase lookup for moved imports without enumerating other projects. */
  searchTickets?(workspaceId: string, phrase: string): Promise<Ticket[]>;
  findTask(key: string, projectId: string): Promise<Ticket>;
  /** The ticket with current readiness, reusing a reading of the same version when the tracker holds one. */
  eligibleTask(ticket: Ticket): Promise<Ticket>;
  relations(id: string, fresh?: boolean, includeChildren?: boolean, knownTicket?: Ticket): Promise<TicketRelation[]>;
  createTicket(projectId: string, fields: Record<string, unknown>, requestId: string): Promise<{ id: string }>;
  updateTicket(projectId: string, ticketId: string, expectedVersion: number | undefined, changes: Record<string, unknown>, requestId: string): Promise<unknown>;
  addComment(projectId: string, ticketId: string, body: string, requestId: string): Promise<unknown>;
  setFeedbackOutcome?(projectId: string, ticketId: string, expectedVersion: number, outcome: FeedbackOutcome, requestId: string): Promise<number>;
  removeRelation?(projectId: string, relationId: string, requestId: string): Promise<unknown>;
  addRelation(projectId: string, ticketId: string, targetId: string, type: 'duplicate' | 'related', requestId: string): Promise<unknown>;
  /** The ticket this one is marked a duplicate of, read fresh. */
  duplicateOf?(projectId: string, ticketId: string): Promise<string | null>;
  /** The tickets of the same project marked duplicates of this one, read fresh. */
  duplicatesOf?(projectId: string, ticketId: string): Promise<string[]>;
  /** Removes Forge's own comments on the ticket whose body `mine` recognizes. */
  removeComments?(projectId: string, ticketId: string, mine: (body: string) => boolean): Promise<unknown>;
}

export const listTickets = (tracker: Tracker, projectId: string, statuses?: string[]) => backgroundRead(() => tracker.tasks(projectId, statuses));

/** What a dispatched run is told about its tracker: where the ticket lives and the tracker's write and ownership rules. */
export interface TrackerRules {
  /** The job header lines naming the project in the tracker, each ending in a newline. */
  header(project: Pick<Project, 'trackerProjectId' | 'trackerWorkspaceId'>): string;
  ticketUrl(projectId: string, ticketId: string): string;
  epicUrl(workspaceId: string, epicId: string): string;
  /** How Forge reads readiness. */
  readiness: string;
  /** Field, write and claim rules for delivering a ticket. */
  delivery: string;
  /** The limit on correcting metadata during an investigation. */
  investigate: string;
}

/** The tracker's Epics; a tracker without them has none. */
export const epicCatalog = (tracker: Pick<Tracker, 'epics'>, fresh?: boolean): Promise<Epic[]> => tracker.epics?.(fresh) ?? Promise.resolve([]);
