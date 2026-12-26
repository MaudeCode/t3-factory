// Phone notifications: each Forge event type's Cowtail delivery, saved as `cowtail.events`.
import { html } from "../lib/h.js";
import { config, busy, actions } from "../lib/store.js";
import { COWTAIL_DELIVERY } from "../lib/format.js";
import { Button, Field, Section, Segmented, Page } from "../ui/index.js";

// Each Forge event type (`cowtail.events`); the test button ignores them.
const NOTIFICATIONS = [
  ["needsYou", "Run needs you", "A run is waiting for your answer."],
  ["failed", "Failures", "A launch or a dispatch failed."],
  ["providerAuth", "Provider sign-in", "Runs paused until you sign in again."],
  ["quotaHold", "Quota holds", "Queued work is waiting for quota."],
  ["noPr", "Finished without a PR", "A run ended without opening a PR."],
  ["finished", "Finished runs", "A run finished with PRs, or an Epic, chain or queued run finished."],
  ["intake", "New intake", "A report was triaged."],
  ["intakeProblems", "Intake problems", "A report failed triage or could not be promoted."],
  ["intakePromoted", "Intake promoted", "A report became a ticket."],
  ["intakeHeld", "Intake held", "Promotion reached its daily limit, or triage paused for quota."],
  ["intakeNeedsYou", "Intake needs you", "A report is waiting for you to decide whether it becomes a ticket."],
];

// The Settings area's Notifications tab; `lead` is its tab strip.
export function Notifications({ lead } = {}) {
  const on = !!config.value.cowtail;
  return html`<${Page} class="settings-page" title="Settings">
    ${lead}
    <${Section} title="Phone notifications"
      hint=${on ? "Sent to Cowtail. Whenever lands in the inbox only. Today is bundled within 5 minutes and held during quiet hours. Now pushes at once and repeats every 10 minutes, up to 3 times, until handled." : undefined}
      aside=${html`<${Button} size="sm" icon="bell" label="Send a test notification" disabled=${busy.value} onClick=${actions.testNotification} />`}>
      ${on
        ? NOTIFICATIONS.map(([key, label, hint]) => html`<${Field} group key=${key} label=${label} hint=${hint}><${Segmented} label=${label} path=${["cowtail", "events", key]} options=${COWTAIL_DELIVERY} /><//>`)
        : html`<p class="hint">Off. Set <code>cowtail.url</code> in config.jsonc and <code>COWTAIL_TOKEN</code> in the Forge .env to send them to Cowtail.</p>`}
    <//>
  <//>`;
}
