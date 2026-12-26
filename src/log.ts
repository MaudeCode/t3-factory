import { QUOTA_HOLDS } from '../web/lib/format.js';
import { readFailure } from './read-context.ts';
import { redactTokens } from './tokens.ts';

/** `FORGE_LOG_VERBOSE=1` also logs every operation, every pass and decisions that changed nothing. */
export const verboseLog = () => process.env.FORGE_LOG_VERBOSE === '1';
// Outcomes that start, change and fail nothing; known holds and reasons a quiet pass reports per stream, model and dispatch.
const QUIET = new Set(['disabled', 'plans-checked', 'watching-streams', 'autonomous-job-running', 'no-eligible-ticket', 'no-eligible-model', 'label-limit', 'overlapping-active-work', 'difficulty-limit', 'needs-classification',
  'waiting-for-idle', 'provider-running', 'provider-disabled', ...QUOTA_HOLDS, 'personal-provider-running', 'personal-provider-recently-active']);
export type Outcome = { reason?: unknown; streams?: unknown; dispatches?: unknown };
/** A pass that ends here decides the same again until its inputs change or a time policy's deadline passes. Any error or unknown reason is not quiet. */
export function quietDecision(d: Outcome): boolean {
  const streams = (d.streams ?? []) as { reason: string; models?: { reason: string }[] }[];
  const held = (reason: string) => reason === 'ready' || QUIET.has(reason); // a ready model or stream that had nothing to start
  return QUIET.has(String(d.reason)) && streams.every(s => held(s.reason) && (s.models ?? []).every(m => held(m.reason))) && ((d.dispatches ?? []) as Outcome[]).every(quietDecision);
}

const secretKey = '(?:api[_-]?key|phase[_-]?key|access[_-]?token|wsTicket|token|password|secret)';
const secretField = new RegExp(secretKey + '$', 'i');
const assignment = new RegExp(String.raw`(${secretKey}["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^&\s"']+)`, 'gi');

function redactSecrets(text: string, hideUrls = false): string {
  return redactTokens(text)
    .replace(/(?:house\.thezoo\.t3factory|https?|wss?):\/\/[^\s"'<>]+/gi, url =>
      hideUrls || /^house\.thezoo\.t3factory:|:\/\/[^/?#]*@/i.test(url) ? '[redacted URL]' : url)
    .replace(/\b(?:(?:Bearer|Basic)\s+[^\s"']+|sk-[^\s"']+|whsec_[a-z0-9+/=]+|(?:gh[pous]|github_pat)_[a-z0-9_]+)/gi, '[redacted]')
    .replace(assignment, '$1[redacted]');
}

export function log(event: string, fields: Record<string, unknown> = {}) {
  if (event === 'decision') {
    if (!fields.dryRun && !verboseLog() && quietDecision(fields)) return;
    const streams = fields.streams as { driver: string; reason: string }[] | undefined, skipped = fields.skipped as { key: string; reason: string; activeTicket?: string; paths?: string[] }[] | undefined;
    fields = { reason: fields.reason, at: fields.at, ticket: fields.ticket, jobId: fields.jobId, threadId: fields.threadId, message: fields.message,
      eligible: fields.eligible, streams: streams?.map(({ driver, reason }) => ({ driver, reason })), skippedCount: skipped?.length,
      skipped: skipped?.slice(0, 5).map(({ key, reason, activeTicket, paths }) => ({ key, reason, activeTicket, paths })), triageSandbox: fields.triageSandbox,
      dryRun: fields.dryRun, wouldStart: fields.wouldStart, wouldWait: fields.wouldWait };
  }
  // Mask whole fields regardless of type. Scrub each JSON string (including keys) without consuming delimiters or escapes.
  const line = JSON.stringify({ time: new Date().toISOString(), event, ...fields }, (key, value) => secretField.test(key) ? '[redacted]' : value);
  console.log(line.replace(/"(?:\\.|[^"\\])*"/g, part => JSON.stringify(redactSecrets(JSON.parse(part)))));
}
export function safeError(error: unknown): string {
  // Read only diagnostic fields, never headers, bodies, stacks or socket/SDK objects.
  const redact = (text: string) => redactSecrets(text, true).slice(0, 180);
  const parts: string[] = [], seen = new Set<unknown>();
  let value = error;
  for (let depth = 0; depth < 4 && !seen.has(value); depth++) {
    seen.add(value);
    if (value === null || typeof value !== 'object') { parts.push(redact(String(value))); break; }
    const fields = value as Record<string, unknown>;
    const type = value instanceof Error ? value.name === 'Error' ? undefined : value.name : fields._tag;
    const code = typeof fields.code === 'string' || typeof fields.code === 'number' ? `[${fields.code}]` : undefined;
    const message = value instanceof Error ? value.message : fields.message ?? fields.detail;
    const text = [type, code, message].filter(v => typeof v === 'string' && v).join(': ') || 'Unknown error';
    parts.push(redact(text));
    if (fields.cause === undefined) break;
    value = fields.cause;
  }
  const read = readFailure(error), prefix = read ? `${read.stage} failed after ${read.elapsedMs}ms: ` : '';
  return (prefix + parts.join('; caused by ')).slice(0, 800);
}
