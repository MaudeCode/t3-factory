// One ticket as the web app shows it: an allowlisted read from the tracker, never a write.
import { TicketNotFound, epicCatalog, type Ticket, type Tracker } from './tracker.ts';
import { trackerRules } from './trackers.ts';
import type { Config } from './config.ts';

type Reader = Pick<Tracker, 'task' | 'relations' | 'epics'>;
const closed = (status: string) => status === 'done' || status === 'cancelled';
const brief = (task: Ticket) => ({ key: task.key ?? task.id, title: task.title, done: closed(task.status) });

// Null when the key is malformed, names a project Factory is not configured for, or the tracker has no such ticket.
// An inbox has no key in the config, so a key outside the delivery projects is resolved by the tracker and kept
// only when it lands in a configured inbox.
// Only the fields below leave the scheduler; tracker rows carry more than a browser needs.
// inboxReads false (agent reads) keeps reporter-written inbox reports out: only configured projects are read.
export async function ticketDetail(c: Pick<Config, 'projects' | 'tracker'>, tracker: Reader, key: string, inboxReads = true) {
  const match = /^([A-Z0-9]+)-\d{1,9}$/.exec(key.toUpperCase());
  if (!match) return null;
  const project = c.projects.find(p => p.key === match[1]), inboxes = inboxReads ? c.projects.flatMap(p => p.inbox ? [p.inbox.trackerProjectId] : []) : [];
  if (!project && !inboxes.length) return null;
  let task: Ticket;
  try { task = await tracker.task(match[0], project?.trackerProjectId); }
  catch (error) { if (error instanceof TicketNotFound) return null; throw error; }
  const inbox = !project && inboxes.includes(task.projectId);
  if (!project && !inbox) return null;
  // A related ticket Factory cannot read, or one in a project it is not configured for, is left out rather than
  // failing the whole read or naming work outside its projects.
  const configured = (t: Ticket) => c.projects.some(p => p.trackerProjectId === t.projectId);
  const related = async (id: string) => { try { const t = await tracker.task(id, undefined, true); return configured(t) ? brief(t) : null; } catch { return null; } };
  const edges = (await tracker.relations(task.id, true, false, task)).filter(r => r.relationType === 'blocks');
  const [blockedBy, blocks, epics] = await Promise.all([
    Promise.all(edges.filter(r => r.targetTaskId === task.id).map(r => related(r.sourceTaskId))),
    Promise.all(edges.filter(r => r.sourceTaskId === task.id).map(r => related(r.targetTaskId))),
    task.epicId ? epicCatalog(tracker).catch(() => []) : [],
  ]);
  const epic = epics.find(e => e.id === task.epicId);
  return {
    id: task.id, projectId: task.projectId, inbox, key: task.key ?? match[0], title: task.title, status: task.status, priority: task.priority,
    difficulty: task.difficulty ?? null, kind: task.kind ?? null, labels: (task.labels ?? []).map(l => l.name), scopes: task.scopes ?? [],
    description: task.description ?? '', acceptanceCriteria: typeof task.acceptanceCriteria === 'string' ? task.acceptanceCriteria : '',
    automationReady: task.automationReady ?? false, holdReason: task.holdReason ?? null, readiness: (task.readiness?.reasons ?? []).map(r => r.message),
    blockedBy: blockedBy.filter(t => t !== null), blocks: blocks.filter(t => t !== null),
    epic: epic?.title ?? null, epicId: epic?.id ?? null, createdAt: task.createdAt,
    url: trackerRules(c).ticketUrl(task.projectId, task.id),
  };
}

// The same read boundary for an Epic, whose workspace and membership the tracker client checks.
export async function epicDetail(c: Pick<Config, 'tracker'>, tracker: Pick<Tracker, 'epic'>, id: string) {
  if (!/^\w[\w-]{0,63}$/.test(id) || !tracker.epic) return null;
  try {
    const { epic, comments, members } = await tracker.epic(id);
    const name = (userId: string) => members.find(member => member.userId === userId)?.name ?? 'Former workspace member';
    return {
      id: epic.id, workspaceId: epic.workspaceId, title: epic.title, status: epic.status, priority: epic.priority,
      assignee: epic.assigneeId ? name(epic.assigneeId) : null, archived: epic.archived,
      description: epic.description, acceptanceCriteria: epic.acceptanceCriteria,
      comments: comments.map(comment => ({ id: comment.id, body: comment.body, author: name(comment.actorId), createdAt: comment.createdAt })),
      url: trackerRules(c).epicUrl(epic.workspaceId, epic.id),
    };
  } catch (error) { if (error instanceof TicketNotFound) return null; throw error; }
}
