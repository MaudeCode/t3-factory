import { z } from 'zod';
import { readContext, waitFor, readPhase } from '../read-context.ts';
import type { ConversationItem, RuntimeToolCall } from '../runtime.ts';
import { humanRequest } from './run.ts';
import type { ProjectionReads, ShellProjection } from './shell-projection.ts';

const sessionSchema = z.object({
  id: z.string(), projectId: z.string(), title: z.string(), createdAt: z.string(), updatedAt: z.string(), deletedAt: z.string().nullish(),
  lineage: z.object({ relationshipToParent: z.string().nullish() }).passthrough().nullish(),
}).passthrough();
export type Session = z.infer<typeof sessionSchema>;
const turnItemSchema = z.object({
  id: z.string(), threadId: z.string(), type: z.string(), ordinal: z.number(), startedAt: z.string(), updatedAt: z.string().nullish(),
  completedAt: z.string().nullish(), runId: z.string().nullish(), messageId: z.string().nullish(), text: z.string().nullish(),
}).passthrough();
// T3 may encode a command wake with its older background_command source name.
const completionSchema = z.object({
  source: z.object({ kind: z.enum(['command', 'background_command']), commandCount: z.literal(1).optional() }),
  sourceRunId: z.string().optional(), outcome: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
  detail: z.string().optional(), detailTruncated: z.boolean().optional(), summary: z.string().optional(),
});
function commandCompletion(item: unknown): ConversationItem['commandCompletion'] {
  const notice = completionSchema.safeParse(item).data;
  if (!notice || notice.detailTruncated) return;
  // Short commands may have only a summary. Never match a truncated label or a batch by guesswork.
  const match = notice.summary?.match(/^Command "(.*)" (?:finished|failed|was stopped)(?: \(exit (-?\d+)\))?$/);
  const input = notice.detail?.trim() || (match && !match[1].endsWith('…') ? match[1] : undefined);
  if (input) return { input, sourceRunId: notice.sourceRunId, exitCode: match?.[2] === undefined ? undefined : Number(match[2]) };
}
const commandSchema = z.object({ input: z.string(), exitCode: z.number().int().nullish() });
// A command T3 has not started yet has no time to report.
const conversationItem = (i: { type: string; startedAt?: unknown }) =>
  i.type === 'assistant_message' || i.type === 'user_message' || i.type === 'dynamic_tool' ||
  (typeof i.startedAt === 'string' && (i.type === 'command_execution' || i.type === 'notification' && !!commandCompletion(i)));
export type TurnItem = z.infer<typeof turnItemSchema>;

const toolCallSchema = z.object({ status: z.string().nullish(), toolName: z.string().nullish(), toolSource: z.object({ key: z.string() }).nullish(), output: z.unknown().optional() });
export function projectToolCall(item: unknown): RuntimeToolCall | undefined {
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

export function parseTurnItem(response: unknown) {
  return z.object({ item: z.unknown().nullable() }).passthrough().parse(response).item;
}

export function projectConversationItem({ id, type, ordinal, startedAt, updatedAt, completedAt, runId, messageId, text, ...tool }: TurnItem): ConversationItem {
  return {
    id, type, ordinal, startedAt, updatedAt, completedAt, runId, messageId, text,
    role: type === 'user_message' ? 'user' : type === 'assistant_message' ? 'assistant' : undefined,
    commandCompletion: type === 'notification' ? commandCompletion(tool) : undefined,
    tool: type === 'dynamic_tool' ? projectToolCall(tool) : undefined,
    // A malformed command keeps its timestamps but loses its detail, so it never fails the page other readers need.
    command: type === 'command_execution' ? commandSchema.safeParse(tool).data : undefined,
  };
}

export class ConversationReader {
  private readonly reads: ProjectionReads;
  private readonly projection: ShellProjection;
  constructor(reads: ProjectionReads, projection: ShellProjection) {
    this.reads = reads;
    this.projection = projection;
  }

  // Only activity and recent history may share a capture. Control and ownership checks always read directly.
  private readonly recentReads = new Map<string, Promise<unknown>>();
  private async recentProjection(id: string): Promise<unknown> {
    const path = `/api/orchestration/threads/${encodeURIComponent(id)}/bounded`;
    if (!this.reads.persistent) return this.reads.request(path);
    readContext()?.check();
    const generation = this.reads.authenticate();
    const key = JSON.stringify([id, generation, ...this.projection.revision]);
    let pending = this.recentReads.get(key);
    if (!pending) {
      pending = this.reads.lifetime.run(() => this.reads.request(path));
      this.recentReads.set(key, pending);
      const remove = () => this.recentReads.delete(key);
      void pending.then(remove, remove);
    }
    const shared = pending;
    const result = await readPhase('t3.thread', signal => waitFor(shared, signal));
    return generation === this.reads.authenticate() ? result : this.recentProjection(id);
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
  async sessions(readShell: ShellProjection['shell']): Promise<Session[]> {
    // A persistent client's shell was validated when it arrived; only the one-shot path reads raw JSON.
    const shell = this.reads.persistent ? await readShell() : z.object({ threads: z.array(sessionSchema), archivedThreads: z.array(sessionSchema).default([]) }).passthrough().parse(await this.reads.request('/api/orchestration/shell'));
    return [...shell.threads, ...shell.archivedThreads].filter(t => !t.deletedAt && t.lineage?.relationshipToParent !== 'subagent');
  }
  /** Message, tool-call and command turn items, oldest first: the recent bounded window without a cursor, else the older page behind `cursor`. */
  async conversation(id: string, cursor?: string): Promise<{ items: TurnItem[]; cursor: string | null; more: boolean }> {
    const base = `/api/orchestration/threads/${encodeURIComponent(id)}`;
    // Only message, tool-call and command items are parsed; other turn item kinds may carry any shape.
    const messages = (items: unknown[]) => z.array(z.object({ type: z.string() }).passthrough()).parse(items).filter(conversationItem).map(i => turnItemSchema.parse(i)).filter(i => i.threadId === id);
    if (cursor === undefined) {
      const page = z.object({ historyCursor: z.string().nullable(), hasMoreHistory: z.boolean(), projection: z.object({ turnItems: z.array(z.unknown()) }).passthrough() }).passthrough().parse(await this.recentProjection(id));
      return { items: messages(page.projection.turnItems), cursor: page.historyCursor, more: page.hasMoreHistory };
    }
    const page = z.object({ items: z.array(z.object({ sourceThreadId: z.string(), item: z.unknown() }).passthrough()), nextCursor: z.string().nullable(), hasMoreHistory: z.boolean() }).passthrough()
      .parse(await this.reads.request(`${base}/history?cursor=${encodeURIComponent(cursor)}&view=activity`));
    // Entries inherited from another thread keep their source; a fork's copies are not this session's own reports.
    return { items: messages(page.items.filter(e => e.sourceThreadId === id).map(e => e.item)), cursor: page.nextCursor, more: page.hasMoreHistory };
  }
}
