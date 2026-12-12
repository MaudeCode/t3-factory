import { html, signal, useState, useEffect, useRef } from "../lib/h.js";
import { authenticated, auth, version, connection, unavailable, retryConnection, config, statusSection, live, jobs, dashboard, notice, dirty, changes, busy, blocked, actions, runChain, message, issues, issuesOpen } from "../lib/store.js";
import { route, NAV, TABS, CONTROLS, follow, visitTab, forgetViews } from "../lib/router.js";
import { Page as PageFrame, useTooltips, Button, Dialog, Confirmation, Toast, Segmented, Switch, Icon, Tag, Meta, RowBody, Popover, RelativeTime } from "../ui/index.js";
import { ago, until, moment, span } from "../lib/format.js";
import { confirmAction } from "../lib/confirmation.js";
import { THEMES, APPEARANCES, theme, choose, appearance } from "../lib/theme.js";
import { display } from "../lib/display.js";
import { Login } from "./Login.js";
import { OperationActions, Operations, Composer } from "./Deck.js";
import { Now } from "./Now.js";
import { TicketPanel } from "./TicketPanel.js";
import { Runs } from "./Runs.js";
import { Queue } from "./Queue.js";
import { Sources } from "./Sources.js";

// Share a single load per route. A late completion updates only its own component, never the current URL.
function deferredPage(name, title) {
  const view = signal(null);
  let pending = false, attempt = 0;
  return function DeferredPage(props) {
    const Page = view.value;
    if (Page) return html`<${Page} ...${props} />`;
    if (Page === false) return html`<${PageFrame} title=${title} actions=${html`<${Button} icon="sync" label="Retry loading page" onClick=${() => { view.value = null; }} />`}>
      <p role="alert">Couldn’t load this page.</p>
    <//>`;
    if (!pending) {
      pending = true;
      const retry = attempt ? `?retry=${attempt}` : "";
      import(`./${name}.js${retry}`).then(module => { view.value = module[name]; }, () => {
        pending = false;
        attempt++;
        view.value = false;
      });
    }
    return html`<div aria-busy="true" aria-label=${title}></div>`;
  };
}
const Settings = deferredPage("Settings", "Settings");
const Cleanup = deferredPage("Cleanup", "Storage");
const Activity = deferredPage("Activity", "Log");

const NewRun = () => html`<${PageFrame} title="Start a run"><div class="start-pop"><${Composer} /></div><${Operations} /><//>`;
const pages = { "/start/new": NewRun, "/": Now, "/start": Now, "/runs": Runs, "/runs/:id": Runs, "/queue": Queue, "/activity": Activity, "/cleanup": Cleanup, "/settings": Settings, "/sources": Sources };
const CONNECTION = { connecting: "Connecting", live: "Live", retrying: "Retrying", polling: "Polling", offline: "Offline" };

// Palette and light or dark choice, kept in this browser.
function ThemePicker({ open, onClose }) {
  const mode = appearance();
  return html`<${Dialog} open=${open} onClose=${onClose} title="Appearance">
    <${Segmented} label="Light or dark" value=${theme.value.appearance} options=${APPEARANCES} onChange=${(v) => choose({ appearance: v })} />
    <div class="swatches" role="group" aria-label="Theme">
      ${THEMES.map((t) => {
        const c = t[mode];
        return html`<button key=${t.id} type="button" class="swatch" aria-pressed=${t.id === theme.value.id} onClick=${() => choose({ id: t.id })}>
          <i>${[c.bg, c.surface, c.accent, c.ink].map((color) => html`<span style=${`background:${color}`}></span>`)}</i>
          <b>${t.label}</b>
        </button>`;
      })}
    </div>
    <p class="display-facts">${display.value}</p>
  <//>`;
}

// The connection indicator doubles as the notification area. Background problems and requests that ended without
// starting add a count; their list opens from here or from an affected page. Problems never pop up on their own:
// a reconnecting stream would flicker.
function Updates() {
  const anchor = useRef(), list = issues.value, state = CONNECTION[connection.value];
  const problems = (error) => error.problems ?? [{ title: error.message, raw: [], subjects: [] }];
  const count = list.reduce((n, i) => n + problems(i.error).length, 0);
  useEffect(() => { if (!count) issuesOpen.value = false; }, [count]);
  // A chain choice opened from the list replaces it.
  useEffect(() => { if (blocked.value) issuesOpen.value = false; }, [blocked.value]);
  if (!count) return html`<span role="status" class=${`conn ${connection.value}`} title=${`Updates: ${state}`}><i></i><span class="conn-label">${state}</span></span>`;
  const close = () => (issuesOpen.value = false);
  return html`<span ref=${anchor}>
    <button type="button" class=${`conn ${connection.value}`} aria-expanded=${issuesOpen.value} aria-label=${`Updates: ${state}. ${count} ${count === 1 ? "issue" : "issues"}`} title="Show issues" onClick=${() => (issuesOpen.value = !issuesOpen.value)}>
      <i></i><span role="status" class="conn-label">${state}</span><b class="badge">${count}</b>
    </button>
    <${Popover} class="issues" open=${issuesOpen.value} onClose=${close} anchor=${anchor} label="Issues" width=${400}>
      ${list.map((i) => html`<section key=${i.source} class="issue-source">
        <header><a href=${i.href} onClick=${(e) => { close(); follow(e); }}>${i.source}</a><span>${i.note ?? html`Last failure <${RelativeTime} at=${i.error.at} />`}</span></header>
        ${problems(i.error).map((p) => html`<div class="issue">
          <p class="issue-title">${p.title}</p>
          ${p.cause && html`<p>${p.cause}</p>`}
          ${p.op && html`<div class="issue-actions"><${OperationActions} op=${p.op} /></div>`}
          ${(p.subjects.length > 0 || p.raw.length > 0) && html`<details>
            <summary>Details</summary>
            ${p.subjects.length > 0 && html`<ul class="issue-subjects">${p.subjects.map((id) => html`<li><${Tag}><code>${id}</code><//></li>`)}</ul>`}
            ${p.raw.map((r) => html`<p class="mono">${r}</p>`)}
          </details>`}
        </div>`)}
      </section>`)}
    <//>
  </span>`;
}

// Pulling down from the top of any page reloads its state. Dialogs and drag handles keep their touches.
const PULL = 60;
function usePullToRefresh(onRefresh) {
  const ref = useRef();
  useEffect(() => {
    const el = ref.current;
    let start = null, pulling = false;
    const reset = () => {
      start = null;
      if (pulling) { pulling = false; el.classList.add("settle"); el.style.height = "0px"; }
    };
    const move = (e) => {
      if (start === null) return;
      const dy = e.touches[0].clientY - start.y;
      // A tap can drift a few pixels. Leave it entirely to the link or button under the finger.
      if (!pulling && Math.max(Math.abs(dy), Math.abs(e.touches[0].clientX - start.x)) < 8) return;
      // A sideways swipe belongs to the scroller under it.
      if (dy <= 0 || Math.abs(e.touches[0].clientX - start.x) > dy) return reset();
      el.classList.remove("settle");
      pulling = true;
      if (e.cancelable) e.preventDefault();
      const d = Math.min(dy / 2, PULL);
      el.style.height = d + "px";
      el.textContent = d >= PULL ? "Release to refresh" : "Pull to refresh";
    };
    // scrollY dips below zero while a bounce settles; that still counts as the top.
    // A scrolled list under the finger, such as an open dropdown, scrolls back up instead.
    const atTop = (target) => {
      if (window.scrollY > 0 || target.closest?.("dialog, .grip")) return false;
      for (let n = target; n && n !== document.body; n = n.parentElement) if (n.scrollTop > 0) return false;
      return true;
    };
    const begin = (e) => {
      const t = e.touches[0];
      start = atTop(e.target) ? { x: t.clientX, y: t.clientY } : null;
    };
    const end = async () => {
      if (start === null) return;
      start = null;
      if (!pulling) return;
      pulling = false;
      el.classList.add("settle");
      if (parseFloat(el.style.height) >= PULL) {
        el.textContent = "Refreshing";
        await onRefresh();
      }
      el.style.height = "0px";
    };
    document.addEventListener("touchstart", begin, { passive: true });
    document.addEventListener("touchmove", move, { passive: false });
    document.addEventListener("touchend", end, { passive: true });
    document.addEventListener("touchcancel", reset, { passive: true });
    return () => {
      document.removeEventListener("touchstart", begin);
      document.removeEventListener("touchmove", move);
      document.removeEventListener("touchend", end);
      document.removeEventListener("touchcancel", reset);
    };
  }, []);
  return ref;
}

// Sidebar expanded or collapsed to icons. A stored choice wins; without one, wide windows start expanded.
const RAIL = "factoryRail";
const storedRail = () => { try { return globalThis.localStorage?.getItem(RAIL) ?? null; } catch { return null; } };
const rail = signal(storedRail() ? storedRail() === "collapsed" : (globalThis.innerWidth ?? 1200) < 1100);
const setRail = (collapsed) => {
  rail.value = collapsed;
  try { globalThis.localStorage?.setItem(RAIL, collapsed ? "collapsed" : "expanded"); } catch { /* private window: the choice lasts until reload */ }
};
// At phone width the sidebar gives way to a top bar and a bottom tab bar.
const PHONE = "(max-width: 600px)";
function usePhone() {
  const [phone, setPhone] = useState(() => !!globalThis.matchMedia?.(PHONE).matches);
  useEffect(() => {
    const media = matchMedia(PHONE), change = () => setPhone(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return phone;
}

// The automation switch with one word of state and, beside a clock, when the scheduler last looked or looks next,
// in the compact form ("1m", "in 20s"); the tooltip says it in full. `bare` leaves the time out.
// One unit only, so the row it shares with the switch and Start never outgrows the sidebar: "36m", "2h", "4d".
const brief = (seconds) => span(Math.max(0, seconds), true).split(" ")[0];
const compactIn = (at, now) => `in ${brief((new Date(at) - now) / 1000)}`;
function Automation({ bare, named }) {
  const on = live.value.enabled, d = statusSection("decision").value;
  const next = d?.at ? Date.parse(d.at) + (config.value.pollSeconds ?? 60) * 1000 : null;
  // The schedule's next change to this switch, if it has one.
  const timer = on ? live.value.schedule.offAt : live.value.schedule.onAt, turns = on ? "Turns off" : "Turns on";
  return html`<div class="auto" title=${`${on ? "Automation on" : "Automation paused"}${timer ? `. ${turns} ${moment(timer)}` : ""}`}>
    <${Switch} label="Automation" checked=${on} disabled=${busy.value} onChange=${() => actions.toggle("enabled")} />
    <small class=${`auto-short${on ? "" : " tone-attention"}`} aria-hidden="true">${named ? (on ? "Automation on" : "Automation paused") : (on ? "On" : "Paused")}</small>
    ${!bare && (!named || timer || d?.at) && html`<span class="auto-time"><${Icon} name="clock" />
      <${RelativeTime} class="auto-when"
        text=${(now) => timer ? compactIn(timer, now) : on && next ? (next > now + 1000 ? compactIn(next, now) : "now") : d?.at ? brief((now - Date.parse(d.at)) / 1000) : "never"}
        title=${(now) => timer ? `${turns} ${until(timer, now)}` : on && next ? `Next check ${next > now + 1000 ? until(next, now) : "due now"}` : `Last check ${ago(d?.at, now)}`} /></span>`}
  </div>`;
}

// Start a run from any page: the start bar in a panel under its button.
function Start({ beside }) {
  const anchor = useRef(), [open, setOpen] = useState(false);
  return html`<span ref=${anchor} class="start">
    <${Button} variant="primary" icon="plus" class="start-btn" aria-label="Start a run" title="Start a run" aria-expanded=${open} onClick=${() => setOpen(!open)}><span>Start a run</span><//>
    <${Popover} class="start-pop" beside=${beside} open=${open} onClose=${() => setOpen(false)} anchor=${anchor} label="Start a run" width=${440}><${Composer} /><//>
  </span>`;
}

function Shell() {
  useEffect(() => forgetViews, []);
  const { page, param } = route.value;
  const [picking, setPicking] = useState(false);
  const controls = page === CONTROLS[0];
  const phone = usePhone();
  const ptr = usePullToRefresh(actions.refresh);
  // Keep the originating page mounted while composing so Back restores its local list state.
  const composerParent = page === "/start/new" && history.state?.railParent;
  const underlying = composerParent || page;
  const Page = pages[underlying];
  const waiting = jobs.value.filter((j) => j.state === "waiting").length;
  const current = (path) => page === path || (path === "/" && page === "/start") || (path === "/runs" && page === "/runs/:id");
  const badge = (path) => {
    const count = path === "/" ? dashboard.value.needs.length : path === "/runs" ? waiting : 0;
    return count > 0 && html`<b class="badge" title=${path === "/" ? "Needs you" : "Runs that need you"}>${count}</b>`;
  };
  const signOut = auth.value.mode === "oidc" ? "Sign out" : "Disconnect";
  const leave = () => dirty.value ? confirmAction({ title: "Discard unsaved changes?", message: "Your unsaved settings will be lost.", label: auth.value.mode === "oidc" ? "Discard and sign out" : "Discard and disconnect" }, () => actions.logout()) : actions.logout();
  const versionTag = version.value && html`<${Tag} tone="label" class="version" title="Version">${version.value}<//>`;
  const wordmark = html`<a class="wordmark" href="/" onClick=${follow} aria-label="Factory: Now"><svg viewBox="0 0 28 26" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M1 24V9h3v2h3v2h2V9h3v2h3v2h3V3h7v21zm3-4h4v-3H4zm7 0h4v-3h-4zm7 0h4v-3h-4zM17 0h9v2h-9z"/></svg><span>T3 Factory</span></a>`;
  const link = ([path, name, icon], groupCurrent = false) => html`<a key=${path} href=${path} title=${name} onClick=${(e) => { if (TABS.some(([key]) => key === path) && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button)) { e.preventDefault(); visitTab(path); } else follow(e); }} aria-current=${current(path) ? "page" : groupCurrent === true ? "location" : undefined}>
    <${Icon} name=${icon} /><span>${name}</span>${badge(path)}
  </a>`;
  const tabbed = new Set(TABS.map(([path]) => path));
  const inMore = NAV.flatMap(([, list]) => list).filter(([path]) => !tabbed.has(path));
  const account = html`<${Button} variant="ghost" icon="paintbrush" label="Appearance" onClick=${() => setPicking(true)} />
    <${Button} variant="ghost" icon="signOut" label=${signOut} onClick=${leave} />`;
  return html`<div data-page=${page} class=${`shell${phone ? " phone" : rail.value ? " rail" : ""}`}>
    ${phone
      ? !controls && html`<header class="top">${wordmark}<span class="right"><${Updates} /><${Automation} bare /><${Start} /></span></header>`
      : html`<aside class="side" aria-label="Sidebar">
        <div class="side-head">${wordmark}${rail.value && !controls && html`<${Updates} />`}<${Button} variant="ghost" size="sm" icon=${rail.value ? "sidebarExpand" : "sidebar"} label=${rail.value ? "Expand sidebar" : "Collapse sidebar"} aria-expanded=${!rail.value} onClick=${() => setRail(!rail.value)} /></div>
        ${!controls && html`<div class="side-run"><${Automation} /><${Start} beside /></div>`}
        ${NAV.map(([group, list]) => html`<nav key=${group} aria-label=${group}><h2>${group}</h2>${list.map(link)}</nav>`)}
        <div class="side-foot">${rail.value ? link(CONTROLS) : !controls && html`<${Updates} />${versionTag}${account}`}</div>
      </aside>`}
    <div class="content">
      <div ref=${ptr} class="ptr" aria-live="polite"></div>
      <main hidden=${!!composerParent} key=${underlying.startsWith("/runs") ? "/runs" : underlying === "/settings" ? underlying : underlying + (param ?? "")}>${controls ? html`<${PageFrame} title="Controls" tools=${account}>
        <div class="factory-control-row"><${Automation} named /><${Updates} /><${Start} /></div>
        <nav class="more-list" aria-label="Factory controls">${inMore.map(item => link(item))}</nav>
        ${version.value && html`<p class="more-version">Version ${version.value}</p>`}
      <//>` : html`<${Page} id=${param} initialTicket=${page === "/start" ? param : undefined} />`}</main>
      ${composerParent && html`<main><${NewRun} /></main>`}
    </div>
    ${phone && html`<nav class="tabbar" aria-label="Pages">
      ${TABS.map(item => link(item, item === CONTROLS && inMore.some(([path]) => current(path))))}
    </nav>`}
  </div>
  <${ThemePicker} open=${picking} onClose=${() => setPicking(false)} />`;
}

// A ticket that waits on other tickets: run the first one that can start, or the whole chain and then the ticket.
function Blocked() {
  const b = blocked.value;
  const tickets = b?.tree.tickets ?? [];
  const byId = new Map(tickets.map((t) => [t.id, t]));
  const now = tickets.filter((t) => !t.blockedBy.length && t.runnable).length;
  return html`<${Dialog}
    open=${!!b}
    onClose=${() => (blocked.value = null)}
    title=${b ? `${b.ticket} waits on ${tickets.length} ticket${tickets.length === 1 ? "" : "s"}` : "Blocked"}
    actions=${html`<${Button} variant="ghost" onClick=${() => (blocked.value = null)}>Cancel<//>
      <${Button} disabled=${!now} onClick=${() => runChain("first")}>Run the first blocker<//>
      <${Button} variant="primary" onClick=${() => runChain("all")}>Run the whole chain<//>`}
  >
    ${b && html`<p class="muted">The whole chain starts every ticket that can start now, within the run limits, continues as tickets finish, and runs ${b.ticket} last.</p>
      <div class="chain">
        ${tickets.map(
          (t) => {
            const ahead = t.blockedBy.map((id) => byId.get(id)?.key).filter(Boolean);
            return html`<div class="chain-row" key=${t.id}>
              <${Tag} tone=${ahead.length ? "" : t.runnable ? "ok" : "attention"}>${ahead.length ? "waits" : t.runnable ? "can start" : "not included"}<//>
              <${RowBody} title=${html`<b class="key">${t.key}</b> ${t.title}`}>
                <${Meta} automationReady=${t.automationReady} priority=${t.priority} difficulty=${t.difficulty || false}>${ahead.length ? `after ${ahead.join(", ")}` : "nothing ahead of it"}<//>
              <//>
            </div>`;
          },
        )}
      </div>`}
  <//>`;
}

function SaveBar() {
  const ref = useRef();
  useEffect(() => {
    let frame;
    const measure = () => {
      const style = document.documentElement.style, height = `${ref.current.getBoundingClientRect().height}px`;
      if (style.getPropertyValue("--save-bar-height") !== height) style.setProperty("--save-bar-height", height);
    };
    // The height changes page padding; apply it outside observer delivery to avoid a resize feedback loop.
    const observer = new ResizeObserver(() => { cancelAnimationFrame(frame); frame = requestAnimationFrame(measure); });
    measure();
    observer.observe(ref.current);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); document.documentElement.style.removeProperty("--save-bar-height"); };
  }, []);
  return html`<div ref=${ref} class="save-bar" role="region" aria-label="Unsaved changes">
  <span>${changes.value} unsaved ${changes.value === 1 ? "change" : "changes"}</span>
  <${Button} variant="ghost" icon="x" label="Discard changes" disabled=${busy.value} onClick=${actions.revert} />
  <${Button} variant="primary" icon="check" label="Save changes" disabled=${busy.value} onClick=${actions.save} />
</div>`;
}

// Cmd or Ctrl+S saves; leaving the page with edits asks first.
function useEditGuards() {
  useEffect(() => {
    const key = (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (dirty.value && !busy.value && !unavailable.peek()) actions.save();
      }
    };
    const leave = (e) => {
      if (dirty.value) e.preventDefault();
    };
    addEventListener("keydown", key);
    addEventListener("beforeunload", leave);
    return () => {
      removeEventListener("keydown", key);
      removeEventListener("beforeunload", leave);
    };
  }, []);
}

export function App() {
  useEditGuards();
  useTooltips();
  const offline = unavailable.value && html`<${Dialog} open dismissible=${false} title="Factory is unreachable"
    actions=${html`<${Button} icon="sync" label="Retry connection" onClick=${retryConnection} />`}>
    <p>Connect to your home network or VPN, such as Tailscale. Factory will reconnect automatically.</p>
  <//>`;
  if (authenticated.value === null) return offline || null;
  if (!authenticated.value) return offline || html`<${Login} />`;
  return html`
    ${config.value && html`<${Shell} />`}
    <${TicketPanel} />
    <${Blocked} />
    <${Confirmation} />
    ${dirty.value && html`<${SaveBar} />`}
    <${Toast} notice=${notice.value} onDone=${() => message("")} />
    ${offline}`;
}
