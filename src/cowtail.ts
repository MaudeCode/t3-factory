import { createHash } from 'node:crypto';
import type { Config } from './config.ts';
import { UNCONFIRMED_LAUNCH, type FactoryEvent, type Store } from './store.ts';
import { log, safeError } from './log.ts';

// The body of Cowtail's POST /actions/api/items (its HTTP actions sit under /actions on the public origin): a source token sets the source, so the item does not name one.
export interface CowtailItem {
  kind: 'alert' | 'failure' | 'approval' | 'question' | 'fyi' | 'done'; urgency: 'now' | 'today' | 'whenever'; title: string; body?: string;
  links?: { label: string; url: string }[]; dedupeKey: string; context?: Record<string, string>;
}
export type CowtailEvents = NonNullable<Config['cowtail']>['events'];
export interface CowtailSettings { url: string; token: string; events: CowtailEvents }
export type CowtailOutcome = { ok: true } | { ok: false; status?: number; message: string } | { ok: false; reason: 'not-configured' };

// Config validation requires both settings or neither.
export function cowtailSettings(c: Pick<Config, 'cowtail'>, token = process.env.COWTAIL_TOKEN?.trim()): CowtailSettings | undefined {
  return c.cowtail && token ? { url: c.cowtail.url, token, events: c.cowtail.events } : undefined;
}

const prLinks = (urls: string[]) => urls.map(url => ({ label: url.replace(/^https:\/\/github\.com\//, ''), url }));

// Each setting in cowtail.events, with the fixed kind of the items it covers. The setting picks their urgency or turns them off.
const KINDS = { needsYou: 'question', failed: 'failure', providerAuth: 'alert', quotaHold: 'fyi', noPr: 'done', finished: 'done', intake: 'fyi', intakeProblems: 'failure', intakePromoted: 'done', intakeHeld: 'fyi', intakeNeedsYou: 'question' } as const satisfies Record<keyof CowtailEvents, CowtailItem['kind']>;

// The journal events that reach the owner's phone and the setting each one belongs to. Every other event posts nothing.
function eventSetting(event: FactoryEvent, events: CowtailEvents, urls: () => string[]): { key: keyof CowtailEvents; title?: string; body?: string } | undefined {
  const { state, reason, stage, message } = event.data;
  if (event.kind === 'provider.auth_expired' && Array.isArray(event.data.jobs))
    return { key: 'providerAuth', body: `Paused jobs: ${event.data.jobs.join(', ')}` };
  if (event.kind === 'thread.needs_input' && !event.data.inactive) return { key: 'needsYou' };
  if (event.kind === 'job.state' && event.jobId) {
    if (state === 'waiting' && (event.data.requestId || event.data.authHold)) return; // The request or provider owns the Cowtail item.
    if (state === 'waiting' && event.data.reportMissing === true) return { key: 'failed' };
    if (state === 'waiting') return { key: 'needsYou' };
    if (state === 'complete' && (events.finished !== 'off' || events.noPr !== 'off'))
      return urls().length ? { key: 'finished' } : { key: 'noPr', title: `${event.text} without a PR` };
    if (state === 'dismissed' && reason === UNCONFIRMED_LAUNCH) return { key: 'failed' };
  }
  if (event.kind === 'dispatch.failed') return { key: 'failed', body: `${stage}: ${message}` };
  if (event.kind === 'quota.hold') return { key: 'quotaHold' };
  if (event.kind === 'plan.state' && state === 'done' && event.text.endsWith('finished')) return { key: 'finished' };
  // Intake: a closed report settles without the owner. With confirmed feedback a spam verdict waits for the owner to confirm
  // it or send it back; anywhere else triage cancels spam and nothing is posted.
  // A hold because the tracker refuses Forge's writes needs the owner to fix the key; a quota pause ends by itself.
  if (event.kind === 'triage.hold') return { key: event.data.cause === 'tracker' ? 'intakeProblems' : 'intakeHeld' };
  if (event.kind === 'triage') {
    if (event.data.outcome === 'triaged' && event.data.verdict === 'spam')
      return event.data.ownerConfirms === true ? { key: 'intakeNeedsYou', title: `${event.data.ticket} looks like spam`, body: SPAM } : undefined;
    const key = TRIAGE[String(event.data.outcome)];
    if (key) return { key };
  }
}
const SPAM = 'Confirm spam closes the report and tells anyone following it; Not spam triages it again.';
const TRIAGE: Record<string, keyof CowtailEvents> = {
  triaged: 'intake', 'needs-owner': 'intakeNeedsYou', unconfirmed: 'intakeNeedsYou', promoted: 'intakePromoted', 'promotion-queued': 'intakeHeld',
  'triage-failed': 'intakeProblems', 'promotion-blocked': 'intakeProblems', 'promotion-failed': 'intakeProblems', error: 'intakeProblems',
};

// A report's failure is keyed on its reason too: the same failure again posts nothing, a different one posts. So is a match Forge left to the owner.
// A spam verdict is keyed apart from the report's other verdicts, so it never replaces an earlier triage item.
const failureReason = (event: FactoryEvent) => event.kind === 'triage' && ['triage-failed', 'error', 'unconfirmed'].includes(String(event.data.outcome)) && typeof event.data.reason === 'string'
  ? `:${createHash('sha256').update(event.data.reason).digest('hex').slice(0, 16)}` : event.kind === 'triage' && event.data.verdict === 'spam' ? ':spam' : '';

export function cowtailItem(event: FactoryEvent, prUrls: (jobId: string) => string[], events: CowtailEvents, origin = process.env.FORGE_PUBLIC_ORIGIN): CowtailItem | undefined {
  const { reason, projectId } = event.data, ticketKey = event.data.ticketKey ?? event.data.ticket, state = event.data.state ?? event.data.outcome;
  const id = event.jobId ?? event.data.planId ?? event.data.requestId ?? event.data.holdId ?? event.data.ticketId;
  if (typeof id !== 'string') return undefined;
  // Completion needs the links to choose between finished and noPr. Other events need them only for delivery.
  let linksForJob: string[] | undefined;
  const urls = () => linksForJob ??= event.jobId ? prUrls(event.jobId) : [];
  const setting = eventSetting(event, events, urls), urgency = setting && events[setting.key];
  if (!setting || !urgency || urgency === 'off') return undefined;
  const requestId = setting.key === 'needsYou' && typeof event.data.requestId === 'string' ? event.data.requestId : undefined;
  const approval = requestId && event.data.kind === 'approval';
  const links = prLinks(urls());
  if (requestId && origin && typeof event.data.threadId === 'string')
    links.unshift({ label: 'Open in T3', url: new URL('/api/threads/' + encodeURIComponent(event.data.threadId) + '/open', origin).href });
  if (setting.key === 'intakeNeedsYou' && origin && typeof ticketKey === 'string')
    links.unshift({ label: 'Open report', url: new URL('/sources?ticket=' + encodeURIComponent(ticketKey), origin).href });
  const body = setting.body ?? reason;
  const context = Object.fromEntries(Object.entries({ ticketKey, projectId }).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1]));
  return {
    kind: approval ? 'approval' : KINDS[setting.key], urgency, title: (setting.title ?? event.text).slice(0, 500),
    ...typeof body === 'string' && body ? { body: body.slice(0, 20_000) } : {},
    ...links.length ? { links: links.slice(0, 20) } : {},
    dedupeKey: requestId ? `t3-factory:input:${id}:${requestId}` : `t3-factory:${event.kind}:${id}:${state}${failureReason(event)}`,
    ...Object.keys(context).length ? { context } : {},
  };
}

// Posts mapped journal events to Cowtail without waiting: a slow or failing Cowtail never holds up or fails a store write.
export class CowtailNotifier {
  private readonly store: Pick<Store, 'jobPrUrls'>;
  private readonly settings: () => CowtailSettings | undefined;
  private readonly request: typeof fetch;
  constructor(store: Pick<Store, 'jobPrUrls'>, settings: () => CowtailSettings | undefined, request: typeof fetch = (...args) => fetch(...args)) {
    this.store = store; this.settings = settings; this.request = request;
  }
  readonly notify = (event: FactoryEvent) => {
    const settings = this.settings();
    if (!settings) return;
    const item = cowtailItem(event, jobId => this.store.jobPrUrls(jobId), settings.events);
    if (item) void this.post(settings, item).then(outcome => { if (!outcome.ok) log('cowtail-error', { dedupeKey: item.dedupeKey, message: outcome.message }); });
  };
  // The owner's check from Settings: pushes at once and ignores the per-event settings.
  readonly test = async (): Promise<CowtailOutcome> => {
    const settings = this.settings();
    if (!settings) return { ok: false, reason: 'not-configured' };
    const at = new Date().toISOString();
    return this.post(settings, { kind: 'fyi', urgency: 'now', title: 'Test notification from Forge', dedupeKey: `t3-factory:test:${at}` });
  };
  private async post({ url, token }: CowtailSettings, item: CowtailItem): Promise<{ ok: true } | { ok: false; status?: number; message: string }> {
    try {
      const response = await this.request(new URL('/actions/api/items', url), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'User-Agent': 'forge' }, body: JSON.stringify(item),
      });
      await response.body?.cancel();
      return response.ok ? { ok: true } : { ok: false, status: response.status, message: `Cowtail item post returned HTTP ${response.status}` };
    } catch (error) {
      return { ok: false, message: safeError(error) };
    }
  }
}
