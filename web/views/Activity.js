import { html, useEffect } from "../lib/h.js";
import { journal, jobs, history, loadHistory } from "../lib/store.js";
import { useViewState, follow } from "../lib/router.js";
import { Segmented, Empty, Timeline, Page } from "../ui/index.js";

const KINDS = [
  ["all", "Everything"],
  ["runs", "Runs"],
  ["decision", "Checks"],
  ["cleanup", "Cleanup"],
  ["triage", "Triage"],
];

export function Activity() {
  const [kind, setKind] = useViewState("activity.kind", "all");
  useEffect(() => {
    if (!history.value) loadHistory().catch(() => {});
  }, []);
  const list = journal.value.filter((e) => kind === "all" || (kind === "runs" ? e.kind.startsWith("job.") : kind === "cleanup" ? e.kind.startsWith("cleanup.") : e.kind === kind));
  const known = new Set([...jobs.value, ...(history.value ?? [])].map((j) => j.id));
  const text = (e) =>
    e.jobId && known.has(e.jobId) ? html`<a href=${`/runs/${e.jobId}`} onClick=${follow}>${e.text}</a>` : e.text;
  return html`<${Page} title="Log" hint="A check is recorded when its outcome changes." count=${list.length}>
    <${Segmented} label="Kind" value=${kind} onChange=${setKind} options=${KINDS} />
    ${list.length ? html`<${Timeline} events=${list} renderText=${text} />` : html`<${Empty}>Nothing recorded yet.<//>`}
  <//>`;
}
