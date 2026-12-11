// Home: what the factory and each provider are doing right now, what waits on the owner, and what the owner queued.
import { Skyline } from "../ui/skyline.js";
import { html } from "../lib/h.js";
import { config, statusSection, dashboard, connection, busy, runtimeName } from "../lib/store.js";
import { follow, ticketClick, useViewState, ticketPanel } from "../lib/router.js";
import { ago, duration, PROVIDERS, PENDING_KINDS, decisionSentence, providerOf, providerName, providerIcon, threadLink, byNewest, operationText, factoryTicket, runTitle, holdNote, safeLink, prLabel, ticketKey } from "../lib/format.js";
import { Icon, RelativeTime } from "../ui/index.js";
import { Machine, Composer, OperationActions, CancelPlan, DismissPlanTicket, planProgress, requestName, Investigate } from "./Deck.js";
import { decide, reportRow } from "./Triage.js";

// How many rows a section shows before "N more"; a phone-width column shows two (see .now-section in style.css).
const LIMIT = 8, NARROW = 2;

// Each row keeps its action separate from the text. On a phone the title leads.
// `href` makes the text a link; the action stays outside it. A ticket run opens its ticket in the panel, where the
// run is one tab away; its link still names the run's page for a new tab.
function Row({ icon, iconLabel, tone, id, title, note, end, href, external, onClick = follow }) {
  const text = html`<span class=${`now-icon ${tone ?? ""}`}><${Icon} name=${icon} label=${iconLabel} /></span>
    ${id && html`<b class="key">${id}</b>`}<span class="now-title">${title}</span>${note && html`<span class="now-note" title=${note}>${note}</span>`}`;
  return html`<li class="now-row" data-anchor=${id || href} aria-current=${id && ticketPanel.value === id ? "true" : undefined}>
    ${href ? html`<a class="now-main" href=${href} onClick=${external ? undefined : onClick}>${text}</a>` : html`<span class="now-main">${text}</span>`}
    ${end}
  </li>`;
}
const runIcon = (job) => ({ icon: providerIcon(providerOf(job)), iconLabel: providerName(providerOf(job)) });

function Run({ job, needs }) {
  const waited = job.lastExecutionAt ?? job.createdAt;
  // A waiting run says what it waits for; an active one, only how long it has run.
  const note = needs && (job.thread?.pending ? PENDING_KINDS[job.thread.pending] ?? `waiting: ${job.thread.pending}` : job.reason);
  // The run's newest pull request, one tap from the row.
  const pr = (job.prUrls ?? []).map(safeLink).filter(Boolean).at(-1);
  return html`<${Row} ...${runIcon(job)} tone=${needs ? "attention" : "ok"} id=${job.label} title=${runTitle(job)} note=${note} href=${`/runs/${job.id}`} onClick=${ticketClick(factoryTicket(config.value, job)) ?? follow}
    end=${html`${pr && html`<a class="now-pr" href=${pr} target="_blank" rel="noopener noreferrer" title=${prLabel(pr)}>${prLabel(pr).replace(/^PR /, "")}</a>`}${needs && job.threadId
      ? html`<a class="btn btn-sm btn-icon btn-primary" href=${threadLink(job)} aria-label=${`Open ${job.label} in ${runtimeName()}`} title=${`Open ${job.label} in ${runtimeName()}`}><${Icon} name="commentDiscussion" /></a>`
      : html`<${RelativeTime} class="now-time" at=${needs ? waited : job.createdAt} form="for" title=${(now) => needs ? `Waiting for you since ${ago(waited, now)}` : `Running for ${duration(job.createdAt, now)}`} />`}`} />`;
}
function Report({ event }) {
  const row = reportRow(event, `open-${event.data.ticketId}`);
  return html`<${Row} icon="inbox" iconLabel="Inbox report" tone="attention" id=${row.key} title=${row.title} href="/sources" end=${decide(row).actions} />`;
}
function Problem({ item }) {
  const p = item.problem;
  return html`<${Row} icon="alert" iconLabel="Problem" tone="attention" title=${p.title} note=${p.cause} href=${item.href}
    end=${p.op && html`<span class="now-actions"><${OperationActions} op=${p.op} /></span>`} />`;
}
function BlockedTicket({ ticket, hold, planIds }) {
  const key = ticketKey(ticket.key);
  return html`<${Row} icon="alert" iconLabel="Not started" tone="attention" id=${ticket.key} title=${ticket.title} note=${hold.reason}
    href=${key && `?ticket=${encodeURIComponent(key)}`} onClick=${ticketClick(key)}
    end=${html`<span class="now-actions">${key && ticket.runnable !== false && html`<${Investigate} held=${{ ...hold, key, id: ticket.id }} />`}<${DismissPlanTicket} planIds=${planIds} ticket=${ticket} /></span>`} />`;
}
// A request that ended without starting needs the owner; one still on its way is in the owner's queue.
function Request({ op, needs }) {
  return html`<${Row} icon=${needs ? "alert" : "play"} iconLabel=${needs ? "Not started" : "Starting"} tone=${needs ? "attention" : ""} title=${requestName(op.input) || "Next eligible ticket"} note=${operationText(op)}
    end=${needs ? html`<span class="now-actions"><${OperationActions} op=${op} /></span>` : op.state === "running" && html`<i class="spinner"></i>`} />`;
}
function Plan({ plan }) {
  const epic = !!plan.epic, key = plan.target?.key;
  const title = epic ? plan.epic.title : plan.target?.title || (plan.queued ? "Queued run" : "Chain");
  const cancel = epic ? `Cancel Epic ${plan.epic.title}?` : plan.queued ? `Cancel the queued run for ${key}?` : `Cancel the chain to ${key}?`;
  return html`<${Row} icon="checklist" iconLabel=${epic ? "Epic" : plan.queued ? "Queued run" : "Chain"} id=${key} title=${title} note=${plan.queued ? holdNote(plan.target?.note) ?? "starts when a slot is free" : `${epic ? "Epic" : "Chain"} · ${planProgress(plan)}`}
    href=${epic ? `/queue?view=epics&open=${encodeURIComponent(plan.epic.id)}` : "/queue"}
    end=${html`<${CancelPlan} plan=${plan} title=${cancel} label=${epic ? "Cancel Epic" : plan.queued ? "Cancel queued run" : "Cancel chain"} icon="x" class="next-run" />`} />`;
}

// A section shows its first rows and expands in place, so every counted item and its action stays reachable here:
// no other page lists reports, problems, requests and runs together.
function Section({ title, tone, items, row, empty, expansion, symbol }) {
  const [open, setOpen] = expansion;
  const n = items.length;
  const more = (limit) => n > limit && html`<button type="button" class=${`now-more ${limit === LIMIT ? "wide" : "narrow"}`} aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? "Show fewer" : `${n - limit} more`}</button>`;
  // An empty section is its heading alone: the count already says there is nothing in it.
  return html`<section id=${tone === "attention" ? "attention" : undefined} tabindex=${tone === "attention" ? -1 : undefined} class=${`now-section ${tone ?? ""}${open ? " open" : ""}${n ? "" : " none"}`}>
    <h2>${title}<small>${n}</small><${Icon} name=${symbol} /></h2>
    ${n ? html`<ul>${(open ? items : items.slice(0, LIMIT)).map(row)}</ul>${more(LIMIT)}${more(NARROW)}` : html`<span class="now-none">${empty}</span>`}
  </section>`;
}

export function Now({ initialTicket } = {}) {
  busy.value;
  const s = dashboard.value;
  const attention = useViewState("now.attention", false);
  const working = useViewState("now.working", false);
  const ci = useViewState("now.ci", false);
  const queue = useViewState("now.queue", false);
  const reveal = (event) => {
    event.preventDefault();
    attention[1](true);
    requestAnimationFrame(() => {
      const section = document.getElementById("attention");
      section?.focus({ preventScroll: true });
      section?.scrollIntoView({ block: "start" });
    });
  };
  const newest = (list) => list.toSorted((a, b) => byNewest(a.job, b.job));
  const needsRow = (item) => item.kind === "run" ? html`<${Run} key=${item.id} job=${item.job} needs />`
    : item.kind === "report" ? html`<${Report} key=${item.id} event=${item.event} />`
    : item.kind === "blocked-ticket" ? html`<${BlockedTicket} key=${item.id} ticket=${item.ticket} hold=${item.hold} planIds=${item.planIds} />`
    : item.kind === "request" ? html`<${Request} key=${item.id} op=${item.op} needs />`
    : html`<${Problem} key=${item.id} item=${item} />`;
  const run = (item) => html`<${Run} key=${item.id} job=${item.job} />`;
  const queued = (item) => item.kind === "request" ? html`<${Request} key=${item.id} op=${item.op} />` : html`<${Plan} key=${item.id} plan=${item.plan} />`;
  const sentence = decisionSentence(statusSection("decision").value);
  const count = (n, label, href, tone) => html`<a href=${href} onClick=${href === "#attention" ? reveal : follow} class=${tone && n ? tone : ""}><b>${n}</b>${label}</a>`;
  return html`<div class="now">
    <header class="now-head">
      <div class="identity"><h1>Now</h1>${connection.value === "live" && html`<span class="stream-live">Live</span>`}</div>
      <${Skyline} />
      <p class="now-counts">${count(s.working.length + s.ci.length, "running", "/runs")}${count(s.needs.length, s.needs.length === 1 ? "needs you" : "need you", "#attention", "tone-attention")}${count(s.queue.length, "in your queue", "/queue")}</p>
    </header>
    ${initialTicket !== undefined && html`<${Composer} initialTicket=${initialTicket} />`}
    ${sentence && html`<p class="now-decision">${sentence}</p>`}
    <div class="strip"><h2 class="capacity-heading">Capacity</h2>${PROVIDERS.map((p) => html`<${Machine} key=${p.driver} provider=${p} />`)}</div>
    <div class="now-grid">
      <${Section} symbol="commentDiscussion" title="Needs you" expansion=${attention} tone="attention" items=${s.needs} row=${needsRow} empty="Nothing needs you." />
      <${Section} symbol="pulse" title="Working" expansion=${working} items=${newest(s.working)} row=${run} empty="Nothing is working." />
      <${Section} symbol="pullRequest" title="CI" expansion=${ci} items=${newest(s.ci)} row=${run} empty="Nothing is in CI." />
      <${Section} symbol="checklist" title="Your queue" expansion=${queue} items=${s.queue} row=${queued} empty="You have nothing queued." />
    </div>
  </div>`;
}
