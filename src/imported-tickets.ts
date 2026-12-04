import { z } from 'zod';
import { ticketSchema, type Ticket } from './tracker.ts';

const sourceSchema = z.object({ key: z.string().regex(/^[A-Z0-9]+-\d+$/), taskId: z.string().regex(/^[\w-]+$/), createdAt: z.iso.datetime() });

// Shared importer evidence: migration and historical collection must agree on identity and creation time.
export function importedTicketSource(ticket: Ticket) {
  const matches = [...(ticket.description ?? '').matchAll(/\n---\nKaneo source: ([A-Z0-9]+-\d+)\nSource task ID: ([^\n]+)\nSource created: ([^\n]+)/g)];
  if (!matches.length) {
    if (/\n---\nKaneo source:/.test(ticket.description ?? '')) throw new Error('Malformed Kaneo import identity');
    return null;
  }
  if (matches.length !== 1) throw new Error('Ambiguous Kaneo import identity');
  const source = sourceSchema.safeParse({ key: matches[0]![1], taskId: matches[0]![2], createdAt: matches[0]![3] });
  if (!source.success) throw new Error('Malformed Kaneo import identity');
  return source.data;
}

export function importedTickets(tickets: Ticket[]) {
  const ids = new Map<string, Ticket>();
  for (const ticket of tickets) {
    const source = importedTicketSource(ticket);
    if (!source) continue;
    if (ids.has(source.taskId)) throw new Error('Ambiguous Kaneo import identity');
    ids.set(source.taskId, ticketSchema.parse(ticket));
  }
  return ids;
}
