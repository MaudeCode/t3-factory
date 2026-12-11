// Where new tickets come from: inbox triage, discovery, upstream releases and T3 sessions. One view each, in the address.
import { html } from "../lib/h.js";
import { config, statusSection, sessionTicketCount, jobs, runtimeShortName } from "../lib/store.js";
import { search, visitView, follow } from "../lib/router.js";
import { ago, until, byNewest, stateLabel, toneOf } from "../lib/format.js";
import { Segmented, Tag, Icon, Empty, Page, Section, RowBody, RelativeTime } from "../ui/index.js";
import { Triage } from "./Triage.js";
import { Upstream } from "./Upstream.js";

const PATHS = { triage: "/sources", discovery: "/sources?view=discovery", upstream: "/sources?view=upstream", sessions: "/sources?view=sessions" };
export const sourcesView = (query) => {
  const view = new URLSearchParams(query).get("view");
  return ["discovery", "upstream", "sessions"].includes(view) ? view : "triage";
};

// One line per project: when discovery last looked there, and whether it is leaving the project alone for now.
function Discovery({ lead }) {
  const c = config.value;
  const state = new Map((statusSection("discovery").value || []).map((d) => [d.projectId, d]));
  const runs = jobs.value.filter((j) => j.kind === "discovery").sort(byNewest);
  return html`<${Page} title="Sources" hint="When no tickets are eligible, a free provider investigates one included project for new work and files tickets.">
    ${lead}
    <${Section} class="list">
      ${c.projects.length
        ? c.projects.map((p) => {
            const d = state.get(p.trackerProjectId), last = runs.find((j) => j.projectId === p.trackerProjectId);
            const text = (now) => !p.enabled ? "Not included in automatic work" : d?.nextAt && Date.parse(d.nextAt) > now ? `Found nothing; resting, looks again ${until(d.nextAt, now)}` : d?.lastAt ? `Last looked ${ago(d.lastAt, now)}` : "Never run";
            return html`<div class="next" key=${p.trackerProjectId}>
              <span class="next-ticket"><${RowBody} title=${html`<b>${p.name}</b>`}><${RelativeTime} class=${p.enabled ? "muted" : "tone-attention"} text=${text} /><//></span>
              ${last && html`<a class="source-run" href=${`/runs/${last.id}`} onClick=${follow} title="Latest discovery run"><${Tag} tone=${toneOf(last.state)}>${stateLabel(last.state)}<//> <${RelativeTime} class="muted" at=${last.createdAt} /></a>`}
            </div>`;
          })
        : html`<${Empty}>No projects yet.<//>`}
    <//>
  <//>`;
}

// T3 sessions report tickets on their own; the list itself is a view of the Queue.
function Sessions({ lead }) {
  const s = statusSection("sessionTickets").value, n = sessionTicketCount();
  return html`<${Page} title="Sources" hint=${`Tickets that ${runtimeShortName()} sessions reported creating, confirmed against the tracker. Nothing here starts on its own.`}>
    ${lead}
    <${Section} class="list">
      ${s?.error && html`<p class="hint tone-attention stale-list"><${Icon} name="alert" />${s.error.message}</p>`}
      <div class="next">
        <span class="next-ticket"><${RowBody} title=${html`<b>${n} ${n === 1 ? "ticket" : "tickets"} not started</b>`}>${s?.at ? html`<${RelativeTime} class="muted" text=${(now) => `Sessions read ${ago(s.at, now)}`} />` : html`<span class="muted">Sessions have not been read yet</span>`}<//></span>
        <a class="btn btn-sm btn-icon" href="/queue?origin=sessions" onClick=${follow} aria-label="Open in Queue" title="Open in Queue"><${Icon} name="arrowRight" /></a>
      </div>
    <//>
  <//>`;
}

export function Sources() {
  const c = config.value;
  // Triage has a view only when a project has an inbox.
  const inboxes = !!c.triage || (statusSection("triageStreams").value || []).length > 0;
  const requested = sourcesView(search.value), view = requested === "triage" && !inboxes ? "discovery" : requested;
  const owed = (statusSection("triageReports").value || []).filter((event) => event.data.stage === "owner").length;
  const due = (statusSection("upstreams").value || []).filter((r) => r.pending).length;
  const tabs = html`<${Segmented} label="Source" value=${view} onChange=${(v) => visitView("sources." + view, "sources." + v, PATHS[v])}
    options=${[...(inboxes ? [["triage", "Inbox triage", owed]] : []), ["discovery", "Discovery"], ["upstream", "Upstream releases", due], ["sessions", `${runtimeShortName()} sessions`, sessionTicketCount()]]} />`;
  return view === "triage" ? html`<${Triage} lead=${tabs} />`
    : view === "upstream" ? html`<${Upstream} lead=${tabs} />`
    : view === "sessions" ? html`<${Sessions} lead=${tabs} />`
    : html`<${Discovery} lead=${tabs} />`;
}
