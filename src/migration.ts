import type { DatabaseSync } from 'node:sqlite';
import type { Store, Job, SessionTicket, SessionThread } from './store.ts';
import type { Ticket } from './tracker.ts';
import { refreshTicket, REPORT_VERSION } from './session-tickets.ts';
import { importedTickets } from './imported-tickets.ts';
export { importedTickets } from './imported-tickets.ts';

export function migrateKaneoState(source: DatabaseSync, target: Store, tickets: Ticket[], projects: Record<string, string>) {
  const identities = importedTickets(tickets);
  const read = <T>(table: 'jobs' | 'session_tickets' | 'session_threads'): T[] => source.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all().map(r => JSON.parse(r.data as string));
  const jobs = read<Job>('jobs'), rows = read<SessionTicket>('session_tickets'), threads = read<SessionThread>('session_threads');
  if (jobs.some(j => ['dispatching', 'running'].includes(j.state))) throw new Error('Finish active legacy runs before migration');
  const missing = rows.filter(row => !identities.has(row.taskId));
  if (missing.length) throw new Error(`Missing verified Kanvil identities for ${missing.length} session tickets`);
  if (rows.some(row => !identities.get(row.taskId)!.description?.includes(`\nKaneo source: ${row.key}\nSource task ID: ${row.taskId}\n`))) throw new Error('Imported source key does not match the legacy ledger');
  if (threads.some(t => t.pending.length || t.backfill || t.error)) throw new Error('Legacy session collection must be settled before migration');
  if ([...threads, ...target.sessionThreads()].some(t => (t.reportVersion ?? 1) > REPORT_VERSION)) throw new Error('Cannot migrate a newer session scan version');
  const marker = 'migration:kaneo-state';
  const prior = target.get(marker);
  if (prior) return { ...JSON.parse(prior), alreadyMigrated: true } as { jobs: number; sessionTickets: number; sessionThreads: number; events: number; alreadyMigrated: boolean };
  const now = Date.now(), at = new Date(now).toISOString();
  const events = source.prepare('SELECT * FROM events ORDER BY id').all();
  const result = { jobs: jobs.length, sessionTickets: rows.length, sessionThreads: threads.length, events: events.length, alreadyMigrated: false };
  target.db.exec('BEGIN IMMEDIATE');
  try {
    for (const job of jobs) {
      const ticket = job.taskId ? identities.get(job.taskId) : undefined;
      target.archiveJob({ ...job, projectId: ticket?.projectId ?? projects[job.projectId] ?? job.projectId,
        taskId: ticket?.id ?? null, sourceIdentity: { backend: 'kaneo', projectId: job.projectId, taskId: job.taskId, ticketKey: job.ticketKey } });
    }
    for (const original of rows) {
      const ticket = identities.get(original.taskId)!;
      const current = target.sessionTicket(ticket.id);
      const row: SessionTicket = { ...original, ...current, taskId: ticket.id, createdAt: original.createdAt,
        firstSeenAt: original.firstSeenAt, sources: [...original.sources, ...(current?.sources ?? []).filter(s => !original.sources.some(old => old.threadId === s.threadId && old.messageId === s.messageId))],
        dismissedAt: current?.dismissedAt ?? original.dismissedAt, consumed: current?.consumed ?? original.consumed };
      refreshTicket(row, ticket, { slug: ticket.key!.replace(/-\d+$/, '') }, { at, now, changed: false });
      row.refreshAfter = new Date(0).toISOString(); // The new service must reconcile snapshots across the cutover gap.
      target.saveSessionTicket(row);
    }
    for (const thread of threads) {
      const current = target.sessionThread(thread.id);
      // A completed current scan may include new post-cutover messages. Keep its greater progress.
      const retained = current && (current.lastOrdinal ?? -1) >= (thread.lastOrdinal ?? -1) ? current : thread;
      target.saveSessionThread(retained);
    }
    const insert = target.db.prepare('INSERT INTO events(id,time,kind,job_id,text,data) VALUES(?,?,?,?,?,?)');
    const lastLegacyId = Number(events.at(-1)?.id ?? 0);
    // Negative IDs retain legacy order below the destination's new events without collisions.
    for (const event of events) insert.run(Number(event.id) - lastLegacyId - 1, event.time as string, event.kind as string, event.job_id as string | null, event.text as string, event.data as string);
    target.set(marker, JSON.stringify(result));
    target.db.exec('COMMIT');
    return result;
  } catch (error) { target.db.exec('ROLLBACK'); throw error; }
}

type Path = (string | number)[];
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
// Legacy connector keys and the paths and values that replace them when reading or saving JSONC.
export function legacyConfigKeys(value: unknown): [from: Path, to: Path, value: unknown][] {
  if (!isRecord(value)) return [];
  const moves: [Path, Path, unknown][] = [];
  const move = (at: Path, row: Record<string, unknown>, from: string, to: string, map = (v: unknown) => v) => { if (from in row && !(to in row)) moves.push([[...at, from], [...at, to], map(row[from])]); };
  move([], value, 't3', 'runtime', v => isRecord(v) ? { kind: 't3', ...v } : v);
  move([], value, 'kanvil', 'tracker', v => isRecord(v) ? { kind: 'kanvil', ...v } : v);
  if (Array.isArray(value.projects)) value.projects.forEach((p, i) => {
    if (!isRecord(p)) return;
    move(['projects', i], p, 't3Id', 'runtimeProjectId');
    move(['projects', i], p, 'kanvilId', 'trackerProjectId');
    move(['projects', i], p, 'kanvilWorkspaceId', 'trackerWorkspaceId');
    if (isRecord(p.inbox)) move(['projects', i, 'inbox'], p.inbox, 'kanvilId', 'trackerProjectId');
  });
  return moves;
}
// Read existing files without editing them.
export function migrateConfigKeys(value: unknown): unknown {
  const moves = legacyConfigKeys(value);
  if (!moves.length) return value;
  const copy = structuredClone(value);
  const at = (path: Path) => path.reduce<any>((row, key) => row[key], copy);
  for (const [from, to, moved] of moves) { delete at(from.slice(0, -1))[from.at(-1)!]; at(to.slice(0, -1))[to.at(-1)!] = moved; }
  return copy;
}
