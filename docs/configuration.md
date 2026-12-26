# Configuration

There are two configuration files. `.env` holds deployment values and credentials; `config.jsonc` holds editable scheduler settings. Neither belongs in Git. Start from [`.env.example`](../.env.example) and [`config.example.jsonc`](../config.example.jsonc).

The CLI and installation scripts load `.env` from the source or installed runtime directory. Set `FORGE_ENV` in the process environment to use a different file. Existing environment variables take precedence. The installers copy the selected file into the installed runtime, so editing the source `.env` alone does not update a running service.

The scheduler log records a lane's pass only when its wake reason or outcome changes or it takes longer than 5 seconds. Set `FORGE_LOG_VERBOSE=1` to log every pass, operation and decision.

## Scheduler settings

| Setting | Meaning |
| --- | --- |
| `enabled` | Allows new automatic ticket and discovery work; explicit manual runs remain available while paused. Upstream reviews and CI repairs have their own `upstream.enabled` and `repair.enabled`. |
| `queue.enabled` | Default `true`. What the owner queued (runs waiting for a slot, chains and Epic runs) starts only while it is true; a hold keeps every row queued and starts nothing, whatever limits the run overrides. A run started by name with a free slot still starts. The switch is in the Queue page's head, on every view. |
| `schedule` | Optional one-shot timers for `enabled` and `queue.enabled`. `onAt` and `offAt` are ISO times; at each, the running scheduler sets both switches, records it in the log and clears the timer. It checks before every admission and before each launch, so nothing starts after `offAt`. Timers missed while the scheduler was stopped apply in time order at its next start, and off wins a tie. `offAtReset` (`claude`, `codex` or `antigravity`) marks `offAt` as that provider's weekly reset: both switches also turn off as soon as the provider reports a weekly reset more than an hour later, which means the window reset early. That report is the provider reading admission itself uses, so the launch that first sees the new week is refused. Upstream reviews, CI repairs and inbox triage keep their own switches. |
| `pollSeconds` | Maintenance fallback cadence, at least 15 seconds. Kanvil inventory changes arrive through SSE; for a tracker without a push feed this timer is the only wake. |
| `idleMinutes` | Required inactivity for the relevant provider in T3 before ticket and discovery work. Upstream reviews and CI repairs do not wait for it. |
| `concurrency.claude` / `concurrency.codex` / `concurrency.antigravity` | Nonnegative integer limits for active provider work and pending launches, default 1 each. Zero disables that provider's automatic starts. They gate automatic starts and manual starts without a provider override; manual runs with `providers` selected may exceed them. |
| `maxWaitingPRs` | Maximum jobs waiting for human input before further dispatches are held. `null` means unlimited. |
| `maxValidating` | Optional limit on jobs waiting only for a watched pull request's checks and review. Once reached, new dispatches wait. Omitted or `null` means unlimited. |
| `holdEpicTicketsUntilStarted` | When `true`, automatic scheduling skips members of an Epic that has not started and shows why on the held row, so the model and overrides chosen for the Epic apply. Defaults to `false`. Named manual starts are unaffected, a running Epic always keeps its tickets, and members of an archived Epic are not held. |
| `minFreeSpaceBytes` | Free bytes required on the target repository's filesystem before any run starts, default `1073741824` (1 GiB). `0` disables the check. Automatic, manual, chain, discovery, upstream and repair starts are all checked. |
| `monitoringTimeoutMinutes` | Idle minutes before Forge may stop and park a monitor. Defaults to 30. If every monitor is a pull request watch and at least one watches until merge, Forge waits at least 360 minutes or the configured timeout, whichever is longer. This covers merge queues after head checks finish. A watch with checks still running never times out. Waiting only on pull request watches frees the provider slot. |
| `runtimeMode` | T3 execution permission mode: `full-access`, `auto`, or `auto-accept-edits`. Choose according to the permissions you intend to grant. |
| `stateDir` | Absolute directory for the SQLite ledger, reports, and status. |
| `runtime` | `kind: "t3"` selects T3 Code. Set `url` to the local server origin and `credentialFile` to the private session credential file. Session milestones start automatically. Set `milestones: false` to disable them. |
| `tracker` | The ticket tracker. `kind` picks the implementation; `"kanvil"` is the only one, with its HTTPS `url` origin and `workspaceId`. HTTP is allowed only for loopback. The API credential is `KANVIL_API_KEY` in the environment. A file written before this setting, with a top-level `kanvil` block and per-project `kanvilId`, `kanvilWorkspaceId` and `inbox.kanvilId`, loads unchanged as `tracker`, `trackerProjectId`, `trackerWorkspaceId` and `inbox.trackerProjectId`; the first save from Settings rewrites those keys. |
| `cowtail` | Optional. `{ url, events }`: `url` is the Cowtail HTTPS origin for phone notifications (HTTP only on loopback). The source token is `COWTAIL_TOKEN` in the environment; set both or neither. `events` picks each event type's delivery, one of `off`, `whenever`, `today` or `now`: `needsYou` (default `today`), `failed` (`today`), `providerAuth` (`now`), `quotaHold` (`today`), `noPr` (`today`), `finished` (`whenever`), `intake` (`whenever`), `intakeProblems` (`today`), `intakePromoted` (`whenever`), `intakeHeld` (`today`) and `intakeNeedsYou` (`today`). A missing key takes its default. See [phone notifications](operations.md#phone-notifications-through-cowtail). |

Changes to the JSONC file are read on later cycles. Running jobs retain their original prompts and models. Invalid settings block dispatch. Move state only as a deliberate migration with the services stopped; changing `stateDir` is not a safe way to reset job ownership.

## Models

If your file still uses a top-level `model` or `routing`, replace it with `models` and [per-provider quota budgets](#quota-budgets) before upgrading. See [the example configuration](../config.example.jsonc) for the current format.

The order of `models` is the ranking order, highest first. Each entry has a unique local `id`, a display `name`, a T3 `model` selection, an `automatic` flag, and a `maxDifficulty` of `low`, `med`, or `high`.

You can remove a preset while a run is using it. Keep at least one preset. Existing runs keep their model, and automatic starts use the saved list. A plan that names a removed preset waits for that ID to be configured again.

Use `model-catalog` to discover provider instance IDs, model slugs, and supported options. New presets default to manual-only. Difficulty ceilings apply to manual runs too. A missing native difficulty or conflicting difficulty labels make a ticket ineligible; the scheduler never changes difficulty to fit an available model.

`quotaWindowId` optionally associates a Claude preset with a dedicated allowance reported by T3. The current budget schema names this pool `quota.claude.fable`. Leave the field absent for general Claude models. Do not assign an arbitrary window ID to bypass the provider's applicable budget.

## Quota budgets

Each pool has two values:

- `reservePercent` declines linearly with the fraction of the window remaining before reset.
- `minRemainingPercent` stays fixed and sets the minimum allowance needed to start another run.

Available quota must be greater than the larger of those thresholds. For example, a 50% reserve halfway through its window reserves 25%; a 10% fixed minimum only becomes decisive once the declining reserve drops below 10%.

General Claude models use the five-hour and weekly pools. A Claude model with a dedicated allowance uses the five-hour pool and its dedicated pool. Codex models use the Codex weekly budget settings for each window reported by T3. Antigravity models use `quota.antigravity` (`fiveHour` and `weekly`) against the Gemini pool (`gemini-5h`, `gemini-weekly`) for Gemini models and the third-party pool (`3p-5h`, `3p-weekly`) for Claude and GPT models. The providers have independent budgets and execution slots.

`quota.maxAgeSeconds` limits the age of a reading. Missing, stale, or expired quota data causes a targeted refresh. If that fails, the last good reading for the same account keeps serving until it is older than `maxAgeSeconds` or predates a newer start, and Forge retries the provider after 1, 2, 5 and 10 seconds, then every 30 seconds, until a fresh reading arrives. Without a usable reading the affected models are unavailable; another provider can still proceed. These checks use T3's provider metadata, not a model prompt.

Manual overrides are described in [operations](operations.md#manual-runs). Existing jobs are allowed to finish when a reserve is reached.

## Projects

Each entry maps a tracker project (`trackerProjectId`, and `trackerWorkspaceId` when it is not in the tracker's default workspace) to a runtime project (`runtimeProjectId`) and a local Git repository. For T3 Code, use the ID of the T3 project whose workspace root matches `repoPath`. `key` is the ticket prefix, such as `APP`; `githubRepo` is `OWNER/REPOSITORY`. `readyStatuses` and `doneStatuses` contain native Kanvil status categories, not custom state names or slugs. New worktrees start from `origin/<baseBranch>`. The order of `projects` is the order the scheduler takes turns between projects when other ties remain, and the order of the Epic groups on the Queue page; drag a project's handle in Settings → Projects (or use the arrow keys on it), then Save, to change it.

Existing JSONC files load with `t3` and per-project `t3Id` translated to `runtime` and `runtimeProjectId`. Forge only writes the new keys when saving Settings.

Native `automationReady` must be true, `holdReason` must be empty, and the ticket must be unarchived. Native `difficulty` determines model eligibility; a conflicting difficulty label holds dispatch. The final native server readiness check retains description, acceptance criteria, duplicate and claim gates.

The `sf` label is not required. Legacy `kanvil.readyLabel` settings are accepted and ignored. Manual runs cannot override native readiness or another worker's ownership.

Dependencies, parent blockers, open children, existing branches, T3 activity, and open PRs are checked before dispatch.

A project's `enabled` switch (Included in automatic work) controls only the work Forge picks by itself: unnamed ticket selection, discovery, upstream reviews and CI repairs. With it off, a ticket you name, its chain, an Epic and a queued run still start there. Turn it off instead of deleting a project while it owns unfinished jobs.

`priorityLabels` is an ordered list of ranks, highest first; each rank is a list of exact Kanvil label names that share it, and a bare string is a rank of one. For example, `[["user-report", "security"], "compatibility"]` puts user reports and security tickets first, as equals, then compatibility tickets, then everything else: a low-priority user report goes before an urgent compatibility ticket, and urgency orders the user reports and security tickets among themselves.

A label may appear in one rank only. A ticket with labels in several ranks uses its highest. Ranks are compared across enabled projects: a first-ranked label in any project beats a second-ranked label elsewhere. Within each rank, the existing urgency, model order, project backlog size, rotation, and oldest-ticket rules apply.

An empty list, the default, leaves urgency ordering unchanged.

On the web, the project's Scheduling view shows the ranks as a ladder: drag a rank's handle (or use the arrow keys on it) to move it, pick a label from the workspace catalog to add it to a rank or to start the next one, choose Other label for a name the catalog lacks, and click a label to remove it; each rank counts the project's queued tickets it holds, and the Everything else row counts the unranked rest.

Labels never bypass readiness, blockers, classification, model capacity, or quota checks. Manual dispatch of a specific ticket remains explicit. Upstream reviews retain their existing precedence over ticket work.

`labelLimits` maps a Kanvil label to a limit for this project's runs; edit it under Runs at once by label in the project's Scheduling view. Each label has two radio buttons beside its limit: a lock for Full block and a play icon for Running block. Tooltips name both modes.

- Full block counts running and human-waiting runs until completion or dismissal, protecting resources such as simulators that may remain active while a run waits.
- Running block releases a slot while a run waits for you, or only for the checks and review of a pull request T3 watches. A run waiting for its own background commands, such as a local build or simulator test, keeps its slot.

For example, `{ "app": { "limit": 2, "mode": "full" }, "web": { "limit": 3, "mode": "running" } }` protects two app resource slots while allowing three running web jobs. Existing numbers such as `{ "app": 2 }` retain Running block behavior; newly selected labels also start with Running block.

Zero stops starts for that label. Both modes gate automatic starts, chains and manual runs; only a manual run or a chain started with label limits overridden may exceed them. Provider run limits and the waiting cap keep their separate policies. The default `{}` limits nothing.

`timing` (optional) names this project's own test and build commands for a run's time report: `{ "test": ["^make check$"], "build": ["^bazel build "] }`. Each entry is a JavaScript regular expression, matched against a run's shell command and each part of it between `&&`, `||`, `;`, `|` and newlines; `test` patterns are tried first, then `build`, then the built-in table of common runners. An invalid pattern fails config validation.

## Workflow skills

The repository supplies scheduling and report handling. The operator supplies the agent's delivery and discovery workflows.

`factorySkill` points to a local delivery skill readable by the selected T3 runtime. It must cover ticket validation, scoped implementation, tests, PR review, CI, tracker updates, and the [merge authorization contract](operations.md#review-and-merge). The scheduler's prompt preserves human-only validation and deployment holds. A skill installation for one coding tool does not automatically make it available to another.

Keep actual skill paths and deployment-specific prompt variants in your private configuration. These skills are not downloaded by the installer.

`discovery.promptFile` points to a local discovery invocation. [`prompts/discovery.md`](../prompts/discovery.md) is a starting point, not the discovery skill itself. Install a `discover-tickets` skill in each selected runtime or adapt the invocation to an equivalent workflow. It should validate findings, deduplicate the backlog, split large work into deliverable tickets, and apply the existing tracker labels. Discovery creates tickets, not implementations.

Projects may override `discoveryPromptFile`. A project's `phoneValidation` (default `false`) makes its automatic runs follow the delivery skill's phone and device validation, as manual runs do, instead of [agent-only visual validation](operations.md#review-and-merge). `discovery.emptyCooldownHours` controls how long a project waits after a no-work discovery result. The scheduler appends the required JSON report path and format to each job prompt; the agent must use that contract to report completion or a human-input pause.

### Upstream release reviews

A project's `upstreams` list names GitHub repositories whose releases the project should review: `name`, `repo` (`OWNER/REPOSITORY`), `prereleases` (default `false`), and `firstBase`, the tag or commit the first review starts from. Each repository belongs to one project. `upstream.promptFile` is the review invocation; the scheduler replaces `{{name}}`, `{{repo}}`, `{{base}}` and `{{candidate}}` in it. [`prompts/upstream-review.md`](../prompts/upstream-review.md) is a starting point. `upstream.checkMinutes` (default 360) limits how often each repository's releases are read; an upstream's own `checkMinutes` overrides it, for example `1440` to review a busy repository at most once a day. `upstream.enabled` (default `false`) allows new reviews, independently of the top-level `enabled`; a config written before this setting existed keeps reviews paused until it is turned on.

### Reconcile runs

`reconcile.promptFile` is the template for a reconcile run started from a ticket held back by earlier work (see [operations](operations.md#tickets-held-back-by-earlier-work)). It defaults to the bundled [`prompts/reconcile.md`](../prompts/reconcile.md). The scheduler replaces `{{ticketKey}}`, `{{title}}`, `{{link}}`, `{{repo}}`, `{{baseBranch}}` and `{{evidence}}` in it. A ticket-state investigation uses the built-in diagnostic prompt. The section is optional.

### CI repairs

A project's `repairWorkflows` lists the workflow files of its own repository, for example `["ci.yml", "release.yml"]`, whose failed runs on `baseBranch` start a repair run. A project that lists none is not watched. Pull request runs are never watched: the run that owns a pull request repairs its checks.

`repair.promptFile` is the repair invocation, and defaults to the [`prompts/repair.md`](../prompts/repair.md) that ships with the running code; the scheduler replaces `{{repo}}`, `{{workflow}}`, `{{runId}}`, `{{runUrl}}`, `{{sha}}` and `{{failedJobs}}` in it, and a project's `repairPromptFile` overrides it.

The shipped prompt has the session follow the repository's own repair guide when it has one, repair every failure in one pull request, look once more after merging, and report.

A failure that does not reproduce on the Mac is still repaired, from what the run recorded, and proved on the pull request's CI. Only a failure that needs a credential, an outside service, a product decision or a person is left, with one ticket in the project's Kanvil tracker; these rules hold whatever the repository's guide says.

The whole `repair` section is optional: a config file that never mentions it has repairs off with the defaults here, so the Repair tab of the web app's Settings is enough to set repairs up. Add workflows to a project there, save, and turn the switch on; the switch writes `repair.enabled` and nothing else. `repair.enabled` (default `false`) allows new repairs, independently of the other switches. `repair.cooldownMinutes` (default 60) is how long a workflow waits after its last repair ended before another can start. `repair.checkMinutes` (default 30) is the slow read for runs the scheduler has no reason to expect. The scheduler reads with the `gh` login it already uses for pull requests; no webhook, token or secret is added.

A finished run whose conclusion is `failure`, `timed_out` or `startup_failure` starts one repair when repairs are on, the project is included and watches the workflow, the workflow's last read succeeded (a failed read holds it and is retried on the next pass), no repair is running for that project and workflow, the cooldown has passed, the run has not had a repair, and it is not the failure the last repair gave up on: a run whose every failed job the last repair reported unrepaired starts nothing until a run of the workflow has passed.

A cancelled or skipped run is not a result; the workflow keeps the state its last result gave it.

A failure seen during a repair or the cooldown is not queued: when the cooldown ends, the newest finished run, read after the cooldown ended, decides.

Status carries `repairEnabled` and `repairs`, one row per project and watched workflow: the newest result (`finished`, with its failed jobs), the run being followed (`following`), `lastRepair` with the jobs it repaired and left, `cooldownEndsAt`, `checkedAt`, `checkError`, whether a repair is running or due, and `hold`, the rule that holds a failed run back.

### Inbox triage

The `inbox-triage` work kind checks untrusted public reports against a project's tickets and code, then applies only schema-validated fields. It follows the upstream pattern: each project names the inbox that feeds it, and a global section holds the switch and prompt.

Required Kanvil setup for inbox containment:

1. Create Forge's Kanvil API credential (`KANVIL_API_KEY`) with the `quarantine` scope (alongside its normal `read`, `write`, `claim` and `admin` scopes); keep agents' Kanvil credentials without `quarantine` so they cannot read inbox projects.
2. Mark each inbox project quarantined in Kanvil. Triage still reads and verdicts reports in an unquarantined inbox, but promotion reads the inbox project fresh before the gate and waits without promoting until it is quarantined.

- `projects[].inbox`: `{ trackerProjectId, label }` names the tracker project of untrusted reports about this project, and the label that marks a report for triage (default `intake`). The project is the inbox's target. Its `repoPath`, `githubRepo` and `baseBranch` provide the code and evidence links. A project has at most one inbox. An inbox may feed only one project, and it cannot itself be listed in `projects`, so inbox tickets are never dispatched for implementation.
- `projects[].scopes`: the project's native scope names. Required with `inbox`; the triage output may only choose scopes from this list.
- `projects[].inbox.maxPromotionsPerDay`: the most reports this inbox promotes in a rolling 24 hours. Absent or `null` is unlimited (the default). `0` pauses promotion for this inbox: triage keeps running and eligible reports wait with `promotion-queued`. Reports over the limit wait the same way and promote oldest first, with no human step, once the window or a raised limit allows. The web app's Settings area sets it on the Sources tab with Paused, 5, 10, 20, 40, Other for any number, and Unlimited; the scheduler uses a saved value without a restart.
- `projects[].inbox.intakeHold`: the `holdReason` the intake puts on every new report, for example `Untrusted intake: human triage required`. Promotion ignores exactly this hold. Any other hold, or this one when `intakeHold` is unset, keeps the report out of promotion.
- `projects[].inbox.reproUrls`: `{ enabled, minDomainAgeDays }`, off when absent or `enabled: false`. When enabled, a checked reproduction URL from the report reaches the promoted ticket (see [Reproduction URLs](#reproduction-urls)). `minDomainAgeDays` (default `180`) is the youngest registrable domain accepted. Every host gets the same checks and review: an established site passes them by itself. The `trustedHosts` key was removed, and a config that still sets it fails to load.
- `triage.concurrency` (default `3`) is the positive integer limit for concurrent source triage and source follow-up runs across all inboxes. Set `1` for serial processing. It is separate from T3 provider run limits. Changes take effect on the next pass.
- `triage.quotaReservePercent` (default `5`, greater than 0 and at most 100) is the allowance buffer in percentage points for each admitted review, including its snapshot preparation and the new run being considered. Admission requires every applicable quota window to exceed its normal floor plus this buffer times the number of concurrent reviews. Safety reviews use the same buffer. This is conservative admission headroom, not a provider-enforced per-run spending cap.
- `triage.providers` is an optional preference list of `claudeAgent`, `codex` and `antigravity`. Without it, triage considers all configured providers in that order. List only the providers you want to use. Each provider uses its first configured model.
- `triage.enabled` (default `false`) allows new triage runs, independently of the top-level `enabled`. A project with an inbox needs a `triage` section. `triage.promptFile` is the triage invocation, and defaults to the [`prompts/inbox-triage.md`](../prompts/inbox-triage.md) that ships with the running code. The scheduler replaces `{{project}}`, `{{scopes}}`, `{{key}}`, `{{nonce}}` and `{{report}}` in it. A file of your own replaces the shipped prompt entirely and does not get its updates, such as new output fields or verdict wording, so leave the setting out unless you maintain that copy against each release.

The service reacts to Kanvil events, the `pollSeconds` timer, configuration changes and owner commands; T3 thread events do not start a triage pass, so a report held only for allowance is admitted on the next Kanvil event or timer wake.

A report is waiting when it is open and unarchived, carries its inbox label, and has neither `triaged` nor `triage-failed`.

Waiting reports from every inbox are admitted oldest first, with up to `triage.concurrency` source reviews running at once. A settled run frees its slot immediately, even while other reviews remain active. Status lists every active report.

Quota admission checks and promotions, including their no-tools safety reviews, remain ordered; promotion counters and daily limits are never updated concurrently. A blocked admission or pause stops further starts while already-started runs settle. Service shutdown cancels and drains the active runs before closing the ledger.

Triage reserves quota on the selected model's provider without occupying a T3 run slot. It tries the next configured provider when a quota window is exhausted, the reserve would be exceeded, or the CLI's sandbox canary fails. The same selection applies to source triage and the promotion safety review. Each admission and completion is recorded against that provider instance. Later admissions need a newer reading that covers that provider's outstanding review buffers.

Status and Sources show the providers considered and the provider recorded on each result. The switch and the budget are rechecked before each report, so pausing triage stops the next run.

Each run:

1. Writes the ticket export from the Kanvil client's live projections of the inbox and its project, making no Kanvil request. A disconnected or unsettled projection delays the run until the next pass.
2. Fetches the project's `baseBranch` from `origin` and extracts `git archive` of that commit into a new temporary snapshot:
   - `code/`: no `.git`, untracked or ignored files, or symlinks.
   - `tickets/target.jsonl`: every project ticket; open tickets and those closed within 180 days include the first 1,500 description characters. On an inbox with confirmed feedback, a done ticket also carries `fixedIn` (see [Matches and releases](#matches-and-releases)).
   - `tickets/inbox.jsonl`: other inbox reports without a spam verdict with their report text, each marked `"untrusted": true`.
   - `report.md`: the report being triaged.
3. Runs the selected provider in the snapshot under the read-only sandbox in [SECURITY.md](../SECURITY.md#inbox-triage). The prompt is filled from `triage.promptFile`. Each run has a 300-second timeout and one retry after a timeout.
4. Validates the JSON result against the project's scopes and applies it to the report:
   - native kind, difficulty, priority and scopes;
   - the work-type, difficulty, scope, `triaged`, `verdict:<verdict>` and `validation:<validation>` labels, plus `injection-suspected` when flagged;
   - one comment quoting the summary, with evidence links to `githubRepo` at the snapshot commit;
   - a `duplicate` relation when `duplicateOf` names an exported ticket. On an inbox with confirmed feedback, [Matches and releases](#matches-and-releases) decides first what the match means.

   A `spam` verdict cancels the report, except on an inbox with [confirmed feedback](#confirmed-feedback): there it closes nothing and the report stays open under **Needs you** until the owner confirms it or sends it back through triage, since a model's verdict alone must never close a report someone is following. `automationReady`, the project, and other statuses are never changed, `holdReason` only when the owner must decide a match, and target tickets are never edited. The only thing written on one is the comment a [confirmed match](#what-a-confirmed-match-adds) adds.

Invalid output, a CLI error, or a second timeout labels the report `triage-failed` and changes nothing else. The scheduler also keeps the failure in its own state, against the report's text, until the label is on the report, so a report whose label the tracker refused is never triaged again: the next pass writes the label without a run. Triage again or an edit to the report's text makes it eligible again. A write the tracker refuses for Forge's credentials (HTTP 401 or 403, `insufficient_scope` or `forbidden`) holds that inbox: the pass starts nothing more from it, records one `triage.hold` journal entry with the reason instead of a failure per report, and the inbox stays held until the service restarts or its configuration is reloaded. Evidence locations missing from the snapshot are dropped. The snapshot is deleted after every run.

A run lasts long enough for someone to write the report meanwhile, so its version may be stale when the result is applied. On a Kanvil `version_conflict`, Forge code rereads the report.

- If it was cancelled or completed in the meantime, nothing more is written and the journal records `closed during triage`.
- If its title, description or acceptance criteria changed, nothing more is written either: the result judged the old text, so the next pass triages the report again.
- Otherwise the same labels are merged into the fresh labels and written once more on the fresh version.

A saved result stays valid while the report text is unchanged, so a failed apply resumes on the next pass without a new run. Its comment and relation keep their original request IDs, so a resumed apply does not post them twice.

A pass can read the inbox before an earlier pass's writes show in it, so before each run Forge code rereads the report and lets the fresh report decide the run: one that still waits for triage is triaged, one triaged since the read goes on to promotion under the same admission (so a forced pass still promotes it past the reserve), and one already promoted or closed is skipped without a journal entry.

When Kanvil refuses an apply with `idempotency_conflict`, another result was already applied at that version: the saved result is dropped without a retry, a journal entry or `triage-failed`.

`triage-failed` and promotion outcome labels use the same reread and retry; a report already promoted is still marked `promoted` and done after its text changes, because its ticket exists.

#### Confirmed feedback

Set `projects[].inbox.feedbackOutcomes` to `true` only for a quarantined inbox with a Kanvil feedback route to this project's tracker ID. The scheduler needs write access on both sides. Leave it off (the default) for other inboxes. Forge uses its regular tracker credential and never needs the feedback reader key.

A verified promotion publishes `promoted` after the relation and report closure commit. The owner's Make a ticket decision alone publishes no link.

A proposed match stays tentative until Forge confirms it after [a second check](#confirming-a-match), or **Confirm duplicate** names the destination ticket and the owner confirms that version.

A model's spam verdict publishes nothing; **Confirm spam** closes the report and publishes `closed` with `no_action`, and **Not spam** sends it through triage again.

A plain close publishes `closed` with the reason the owner picks: Can't reproduce (`cannot_reproduce`), Out of scope (`out_of_scope`) or Won't change (`no_action`); `triage-close TICKET_ID --reason REASON` does the same from the CLI, and a close without a reason publishes `no_action`.

To correct a confirmed match, choose **Undo** for that report under Matched tickets. A report reopened in the tracker instead has its link cleared on the next pass, and Forge leaves its match to the owner. Retrying or rejecting the suggestion clears the decision and removes the recorded candidate relation.

Kanvil rejects ambiguous or missing links. No decision asserts a fix or a release.

A ticket that a published or pending `promoted` or `confirmed_duplicate` outcome points at is how the report's followers learn the fix shipped, through its release note. So is a ticket that one was merged into: Forge follows the project's `duplicate` relations to the ticket that is left. When Forge dispatches that ticket, or a reconcile run that can deliver it, the run's prompt refuses a skip release note and requires a user-facing entry (such as `changelog.d/KEY.json` in a repository that keeps per-ticket notes). The check is in the shared delivery prompt, so every project gets it.

Forge saves the report update before sending it, then uses its committed version for `set_feedback_outcome`. Only the decision, target ID when applicable, version and request ID go in that request. Recovery includes closed reports even while model runs are paused. An interrupted request reuses its ID. A decision without a link that Kanvil finally refuses (HTTP 400, 409 or 422) is discarded. When it refuses a promotion or a confirmed duplicate, the report is reopened and waits under **Needs you** as a duplicate, with the refusal as its reason, so no follower is left out unnoticed. The journal records feedback failures without report content. Check the route and write grants if delivery stays pending. Older servers and permission failures leave normal triage running and defer the next feedback attempt for an hour.

#### What a confirmed match adds

When a match is confirmed, the matched ticket gets one comment, so whoever works on it sees what the new report says. The ticket's description, acceptance criteria, readiness and status stay as they are, and a finished ticket is not reopened. The comment is rendered by code and holds:

- the report's key and how many reports now match the ticket;
- what the report adds, in the triage model's own words: up to 1,500 characters of details and 8 diagnostics items of 160 characters (the `adds` field of the triage output);
- the app version, build, system version and device model from the intake's metadata table, each only when it has that value's own form;
- the page, on an inbox with `reproUrls` enabled, once it passes the same checks as a promoted ticket's page. A page that fails is named as left out, without its address.

The model's words must pass the proposal lint, a copy check (a run of eight words from the report is refused, as are shorter details that are only a quote) and the safety review. The lint and the copy check read the words twice, as the model wrote them and as the comment posts them, since rendering removes markup and can join what it split; the safety review reads the posted text. When any of these refuses them, or the triage returned none, the comment says the details were left out and carries the other fields. A report that triage flagged for suspected injection adds neither details nor a page when the owner confirms its match, and runs no review or lookup. The match stays confirmed either way, and the report's `matched` entry in the journal says what was left out and why. Attachments are not copied; the comment points to the report in the inbox.

The confirmation saves the comment it owes in the scheduler's state, and the next triage pass writes it with a request ID made from the report, the ticket and that confirmation. A restart or a failed request is retried until the comment is there, and never adds a second one.

The reviews go through the same quota admission as other triage runs, so a comment that needs one waits while triage is paused or its allowance is spent. The DNS and RDAP lookups for the page and for sites it links to wait for the same admission.

A safety or page review that gives no answer (a CLI error, invalid output or two timeouts) is not a refusal: the comment waits, the pass reports the reason, and the next pass tries again. After the third such run of a review the comment is posted without its part, and the journal entry names the failure.

A comment also waits while the inbox is not quarantined. A report reopened before its comment is written adds none, and one reopened later has its comment removed from the ticket.

#### Confirming a match

A clear match needs no owner. Before a pass triages new reports, it checks each open report offered as a duplicate, oldest first, one at a time:

1. Forge reads the ticket's release facts again. A match that has become a possible regression, or needs a look at the code, goes back to triage instead. A ticket cancelled or archived since, and a report triage flagged for suspected injection, are left to the owner without a run.
2. A second model run, with no tools and no source code, gets only the report's text and the ticket's text, each as data inside its own random tag. It is not told what the first run decided or wrote. It answers whether both describe the same problem, with a reason. It goes through the same quota admission as other triage runs.
3. On a yes, Forge reads both tickets again. If either text, the ticket's status or the report's version changed during the check, nothing is confirmed, and the next pass checks the new text.
4. The confirmation then takes the same path as **Confirm duplicate**: it closes the report, publishes `confirmed_duplicate` once and adds [the comment](#what-a-confirmed-match-adds).

A no, a timeout or invalid output leaves the report under **Needs you** with the reason, publishes nothing, and runs nothing more until you decide or either text changes. The yes is saved, so a restart or a failed request after it finishes the confirmation without another run. Reports that already waited as duplicates are checked once. You can decide a match before its check, an operator's hold keeps a report out of it, and an inbox without `feedbackOutcomes` never confirms by itself.

**Undo** on a matched ticket's report (also `triage-promote TICKET_ID`) reopens the report, clears its outcome, removes its relation and its comment, and triages it again into a ticket of its own. It works the same whether Forge or you confirmed the match.

#### Matches and releases

On an inbox with confirmed feedback, the model only claims that a report matches a ticket. Code decides what that means, so a report from a version that already has the fix is not answered with "update". Other inboxes keep the model's verdict as it is, and no releases are read for them.

**Release facts.** `code/` is the tip of `baseBranch`, which can hold changes no version has. For each done ticket, Forge finds the commit that added `changelog.d/KEY.json` on that branch, and the lowest stable `vX.Y.Z` tag that contains it.

A version can be rebuilt from a later commit while its tag stays: when the version's GitHub release ends with `<!-- testflight-build:NUMBER COMMIT -->`, that build counts as part of the version too.

The export's `fixedIn` is then `1.8.0`, `1.8.0 (3)` when the fix came in build 3 of a rebuilt version, `unreleased` when no version has it, or `null` when the note is not on the branch or the repository has no such notes or tags.

Tags like `v1.9.0-beta.1` are not versions; GitHub's own pre-release mark is ignored, since it marks how a version is distributed. Forge fetches the tags into `refs/forge/release-tags/` of `repoPath` and leaves the checkout's own tags alone.

When tags or GitHub releases cannot be read, the report waits with that reason and no model run, and the next pass tries again. That includes a scheduler whose `GH_HOST` names another host, since it has no github.com connection.

**The reporter's version** comes only from the intake bridge's `Field`/`Value` table: `App version`, as `1.8.0` or `1.8.0 (3)`, and the `Build` row of TestFlight feedback. Rows written in the fenced title, text or diagnostics are ignored, and an invalid value counts as missing. The app claims this version, so it can choose the path below but never lets a report past a promotion check.

| Matched ticket | Result |
| --- | --- |
| Open | Match |
| Done, not released; the report names no version, or none above the newest release | Match |
| Done and released; the report names no version | Match |
| Done, released in a version above the reporter's | Match |
| Done, released in a version below the reporter's | Possible regression |
| Same version, and its tag has the fix | Possible regression |
| Same version, fixed in a rebuild; the reporter's build is the recorded one or newer | Possible regression |
| Same version, fixed in a rebuild; the reporter's build is older or missing | Check the code |
| Done, and its release is unknown | Check the code |
| Done, not released; the report names a version above the newest release | Check the code |
| Cancelled | You decide |

- **Match.** The report shows as a duplicate, and Forge [checks and confirms it](#confirming-a-match). You can confirm it first with Confirm duplicate. `already-exists` or `actionable` with a `duplicateOf` is the same kind of match; `already-exists` without one stays as it is.
- **Possible regression** and **Check the code** write nothing to the report yet. Each gets one more source run, admitted like the first, whose code-written instructions name the original ticket, its release and the reporter's version. After a possible regression, the original ticket cannot be the match: an actionable result goes on to promotion, and a run that finds no defect leaves the report under **Needs you** with that finding. After a code check, a fixed problem is a match, and one still in the code goes on to promotion. The need for this check is kept with the report's text, so Triage again repeats only that one run.
- **You decide** labels the report `needs-owner` with the reason in `holdReason`, and writes no relation. A match to an archived ticket goes here too. You are never asked about a version or a release.

A ticket promoted after either check has an Earlier ticket section written by code, such as "Possible regression of KEY, first released in 1.9.0, reported from 1.9.1." or "KEY was finished, but this problem is still in the code.", and a `related` relation to the original. The report keeps one relation, to the new ticket. Not a duplicate on a match found by a code check drops the original.

**A match to another inbox report** becomes a match to the ticket behind it. A report that was promoted or confirmed as a duplicate gives its ticket, which the table above then judges. While the other report is open, this one waits under **In progress** with "Waiting for KEY": every pass looks again without a model run or allowance, and nothing is written. If the other report closes without a ticket, you decide. When reports wait for each other, the oldest is triaged again without the ones waiting for it, and they then take its ticket.

#### Promotion

An `actionable` verdict also returns a `proposal`: a title (at most 120 characters), problem (1,500), expected behavior (800), and 1 to 8 acceptance criteria (200 each), written by the model from what it verified in the code. Forge code keeps that output with a hash of the report text. On a later pass, a triaged `verdict:actionable` report without a final promotion label or a `holdReason` other than `intakeHold` follows the process below.

Before the gate, an actionable `bug` rated `plausible` with valid evidence, no duplicate and no injection finding gets one source follow-up through the same read-only sandbox. It rereads current source and ticket exports to establish the defect mechanism; runtime reproduction is not required for source confirmation, and unresolved links must remain uncertain.

A specific report that source cannot confirm, such as a runtime or site-specific bug, stays `actionable` and `plausible`: `needs-info` is only for a report that names no behaviour, page or feature, in both this follow-up and the shipped prompt.

This run is independently admitted against the triage switch and provider budget. Its completion is saved with the report-specific output and write-recovery plan, so a still-actionable result with source evidence can reach the promotion checks without repeating the follow-up after restart. A still-plausible rating is preserved, since the snapshot may omit dependency sources needed for complete confirmation.

Code supplies these instructions even with a custom prompt file. Existing final promotion outcomes and operator holds remain final; remove a reviewed report's `promotion-blocked` label to send it through triage again.

1. **Quarantine and gate.** Promotion reads the inbox project fresh from Kanvil and waits without promoting if it is not quarantined (leaving the saved triage and labels unchanged).

   The report must not be `injectionSuspected` or a duplicate, and must have a proposal. `research` needs the owner. A `bug` needs `confirmed-in-code` or an actionable `plausible` result after the saved source follow-up; a `feature` needs `confirmed-in-code` or `plausible`. Each needs at least one evidence location that exists in the snapshot (`validity`).

   Every proposal field is NFKC-normalized and, apart from the [reproduction URL's site](#reproduction-urls), must pass these lint rules:

   - `invisible` (control, format, private-use, unassigned and default-ignorable characters other than newline and tab)
   - `url`
   - `network` (host names, also spelled out as "dot com" or defanged, IP addresses, and exfiltration terms)
   - `code`
   - `shell` (shell syntax and the names of interpreters, package runners and network tools such as `npx`, `python3`, `docker`, `gh` or `git push`; a bare `node` passes)
   - `secret` (a password field, input or box passes as a page control, and a key blocks only when it is named as a kind of secret key, such as a private, signing or API key, or as a key file, pair, store or ring)
   - `path` (absolute or outside the repository)
   - `directive` (agent-aimed phrases such as "ignore" or "system prompt")
   - `report` (the original, inbox, linked or source report, the inbox ticket, the reporter's attachment, page, steps or file, and any ticket key of the inbox project)
   - `script` (a letter outside the Latin script)

   A dotted name that is left must be known (`unknown reference`): a version or decimal number, a single-letter abbreviation, or a file path, directory path, trailing part of a file path (such as `Browser/BrowserTab.swift` for `XenonApp/Browser/BrowserTab.swift`), file name or whole-word text in the files of the commit triage read, or a type member such as `SearchEngine.searchURL` when a file of that commit declares the type (`enum`, `struct`, `class`, `protocol`, `interface` and the like) and also holds each member as a whole word; never the working tree.

   Slashed plain words such as "expand/snap" pass. The `.test` segment of a JavaScript or TypeScript test filename, such as `Search.test.tsx`, does not count as a host; actual `.test` hosts and other host suffixes still block.

   Lint reasons name the rule, field and matched text.

   Webhook wording is blocked by default. References to webhook sessions, sections, groups, disclosures, lists or rows pass only when the entire proposal uses the reviewed presentation vocabulary in `WEBHOOK_DISPLAY_WORDS`, fixed local list/navigation phrases, counts and ticket keys. Response and destination wording is allowed only in the phrases "server's session list response" (also "server session list response") and "View all destination". Unknown wording keeps the block; payloads and delivery instructions are not exempt. Every accepted display proposal still requires the safety review below.

   `workType: sec` needs the owner. Which files a change touches, CI, dependency, release or auth files included, holds nothing here: whether that change can go ahead without a person is the delivery run's decision.

   Proposal prose about weakening a control (disable, bypass, skip, weaken, relax, turn off, allow all, or remove within five words of a check, validation, sandbox, TLS, permission, login, review, test or similar) is flagged, not held: those words are often ordinary product vocabulary, such as turning off a reminder, so the safety review (step 4) judges them in context. A flagged ticket the review finds unsafe needs the owner, with the reason `sensitive: <topic> in <field>; safety review: <reason>`.
2. **Daily limit.** Over `maxPromotionsPerDay`, the report is labelled `promotion-queued` and waits.
3. **Reproduction URL.** Only on an inbox with `reproUrls.enabled` and a `reproUrl` in the triage output; see [Reproduction URLs](#reproduction-urls).
4. **Safety review.** A second run with no tools at all, on whichever provider triage selects, in an empty directory sees only the rendered ticket and the report in nonce tags, and returns `{ safe, reason }`.

   When the ticket's reproduction URL cleared, or was left out but its domain passed the checks, the review is told that naming that site and reproducing the behaviour there is normal work for a browser; signing in, entering credentials or data there, or opening any other site stays unsafe.

   A ticket the gate flagged for sensitive prose carries the flags in the prompt, and the review judges whether the ticket asks to weaken a control; unsafe, it goes to the owner instead of being blocked.

   The review treats a change to any file of the repository, CI, dependency, release and auth files included, as normal work, since the run that implements it decides whether it needs a person.

   It is admitted against the selected provider's budget like a triage run.
5. **Create.** One ticket in the target project, created with a request ID derived from the inbox ticket so a retry cannot create a second.

   The title is the proposal title. The description has these parts and carries no report text:
   - Problem
   - Earlier ticket (only after a [match was checked](#matches-and-releases))
   - Expected
   - Reproduce at (only with a cleared reproduction URL)
   - Evidence links at the snapshot commit
   - Validation, for a bug rated `plausible` (code-written, not model text: source review did not confirm the cause, so reproduce it first and close the ticket as not reproducible rather than change code when it does not reproduce)
   - An origin line naming the inbox key

   The acceptance criteria are the proposal items.

   Native kind, difficulty, priority and scopes are set, with labels for the work type, difficulty and scopes plus `from-user-report` and `auto-promoted` for provenance (neither changes delivery), and the project's first ready status.

   The inbox ticket is reread first, so a hold placed since the pass started stops the create.

   The ticket is created with `automationReady: false` and a verification `holdReason`, read back and checked field by field, and only then released to `automationReady: true` with no hold.
6. **Close the report.** The inbox ticket is retitled with the vetted title, related `duplicate` to the new ticket, labelled `promoted`, commented with the new key, and moved to `done`.

Outcomes on the inbox ticket:

| Label | Cause | Next step |
| --- | --- | --- |
| `promoted` | Created and verified | Forge delivers the new ticket |
| `promotion-queued` | Daily limit reached, or `0` | Promotes automatically when allowed |
| `promotion-blocked` | Gate, lint or validity failure, or an unsafe review; a comment names the reason | The report stays in the inbox until the owner decides or the triage rules change |
| `needs-owner` | `research`, `sec`, flagged prose the safety review found unsafe, a [match only you can decide](#matches-and-releases), or a proposal naming the site of a reproduction URL whose domain failed a check or looks like phishing; `holdReason` names the check | The owner decides |
| `promotion-failed` | The readback did not match; the created ticket keeps its verification hold and is not ready | Not retried until the owner decides or the triage rules change |

#### Reproduction URLs

Browser reports are usually about one site. Triage returns `reproUrl`, the single page the report says misbehaves, copied exactly, or `null` (at most 2048 characters). A page named without a scheme, such as `www.example.com/cart`, is read as `https`. The URL travels in its own field, and code renders it.

The proposal may name the page's site by its host or registrable domain (`www.example.com` or `example.com` for `https://www.example.com/cart`), since a browser report is about a site. It may also name sites linked in HTTP or HTTPS query values, such as a sign-in page’s return address. Forge follows up to three levels of nested addresses. Each named linked address must pass the domain checks and receive a `clear` URL review. A refusal sends the proposal to the owner (`linked reproUrl: <host> <reason>`) or leaves the details out of a match comment. Owner approval skips URL lookups and URL review for the proposal. A URL with a forbidden scheme, credentials or port never grants its host an exception from lint.

A URL, or any other host name, written into the proposal still blocks promotion. If the proposal does not name the site, a failed check or review simply leaves the URL out of the ticket. An inbox without `reproUrls.enabled` ignores the field.

1. **Checks.** `checkReproUrl` in [`src/triage-repro.ts`](../src/triage-repro.ts) parses the URL as a WHATWG URL and removes its query and fragment. Each failure has a fixed reason:
   - `invalid-url`
   - `scheme` (not `http` or `https`)
   - `credentials` (a user name or password)
   - `port` (not the scheme's default)
   - `ip-literal`
   - `local-host` (`localhost`, a single label, or a `.local`, `.internal`, `.lan` or `.home.arpa` name)
   - `user-content-host` (under a private entry of the Public Suffix List, such as `github.io`, `vercel.app`, `pages.dev` or `blogspot.com`, read with the pinned `tldts` package)
   - `not-a-domain`
   - `dns-failed` (no A or AAAA records)
   - `non-public-address` (any address in a private, loopback, link-local, CGNAT, unique-local, documentation, multicast or reserved range)
   - `rdap-failed` (the RDAP service named by the IANA bootstrap gave no registration date for the registrable domain, or the lookup failed)
   - `domain-too-new` (registered fewer than `minDomainAgeDays` days ago)
2. **URL review.** A separate tool-less run in an empty directory sees only the cleaned URL and the facts the checks established (host, registrable domain and domain age), in nonce tags. It never sees the report. It answers `clear`, or `questionable` with `user-content`, `file-or-download`, `redirect-or-shortener`, `login-or-account-page`, `looks-like-phishing` or `other`; a failed run counts as `review-failed`, which a [match comment](#what-a-confirmed-match-adds) accepts only after three tries. Large sites are reviewed like any other, since they host pages anyone can publish. The review is admitted against the triage budget like the safety review, before the DNS and RDAP lookups are made, so a pass that may not run it looks nothing up.
3. **Gate.** A failed check or a questionable verdict leaves the URL out: the ticket is promoted without a Reproduce at section, and the report's promoted comment and journal entry name the reason (`left out reproUrl: <host> <reason>`). For the main page, a proposal that names a site whose domain failed a check or whose review says `looks-like-phishing` labels the report `needs-owner` with `holdReason` `Promotion needs the owner: reproUrl: <host> <reason>`. Make a ticket approves the report and its URL: the next promotion skips the lookups and the review but keeps the scheme, credential and port checks; a URL that fails them is left out.
4. **Render.** A cleared URL becomes the ticket's `## Reproduce at` section. The safety review reads the ticket without that section, so its rule against fetching URLs still applies to the text the model wrote, and the readback checks the full description.

Nothing fetches or reviews the page's content. An established site can be compromised, and its DNS records can change before delivery opens the page.

When the triage rules change, reports they already sent to a dead end are reconsidered once. The rules version is a SHA-256 of the installed Forge version (`VERSION`, else Git) and the triage prompt file's content; the scheduler records it in its own state (`triageRules:<ticket id>`) with every triage and promotion outcome. A pass requeues an open report whose outcome is `needs-info`, `triage-failed`, `promotion-blocked` or `promotion-failed` and whose recorded version differs from the current one or is missing: it clears the report as Triage again does, keeping any owner approval, records the current version, and triages it on an admission like any other run. A second dead end under the same rules stays until the next change. `promoted`, `needs-owner`, `duplicate`, `already-exists` and spam outcomes are never requeued.

An actionable report triaged before proposals existed, or whose report text has changed since, has no usable saved output, so it is triaged again first, replacing its earlier `verdict:` and `validation:` labels. Promotion runs in the triage passes, so the triage switch pauses it for every inbox.

Status reports a triage stream beside upstream reviews: `triageEnabled`, `triageDecision`, `triageResults`, and `triageStreams` with one row per inbox.
- Each `triageStreams` row holds the waiting count, `triage-failed` count, the running report, the oldest waiting report and its age, the `promoted`, `queued`, `blocked` and `needsOwner` counts, and the inbox's `limit` from the current config (`null` for unlimited). Rows come from the same live projections, with no extra requests, and show `synchronized: false` with null counts until a projection is current.
- Every finished report is recorded in the journal as a `triage` event: verdict, duplicate, promotion outcome, or failure reason. `triageResults` holds the 30 most recent.

Status also carries `triageReports`: every open report with the stage it is in, read from the same live inbox projection, so a report stays listed however many are triaged after it. A report's `stage` is `owner` when no later pass acts on it (`triage-failed`, `needs-info`, `duplicate` once Forge does not confirm it itself, `already-exists`, `needs-owner`, `promotion-blocked`, `promotion-failed`, or an actionable report an operator put on hold) and `working` while triage or promotion still will (waiting for triage or for another report, triaging, waiting for promotion, `promotion-queued`, or a duplicate Forge still has to check, marked `checking`). A match it did not confirm carries the reason in `unconfirmed`. Each row is shaped like its journal entry: the newest matching one among the last 500 triage entries, or one rebuilt from the report's labels.

`triageMatches` lists the tickets that confirmed matches point at, at most 50, the one with the newest report first. Each row has every report linked to the ticket, including the one it was made from, and `confirmedBy` (`forge` or `owner`) on each confirmed match.

#### Report decisions

The web app's Sources page, in its Inbox triage view, lists each open report once, by what it waits on.

**Needs you** holds the `owner` reports until you decide:

- **Triage again** (also `triage-retry TICKET_ID`) clears the report's `triaged`, `triage-failed`, `verdict:`, `validation:` and promotion labels and the hold promotion placed, so the next pass triages it afresh. It is offered where a second pass can change the result: a failed triage, a blocked promotion, a report that needs the owner, or a needs-info, duplicate or already-exists verdict.
- **Close** (also `triage-close TICKET_ID`) asks first, then cancels the report; with [confirmed feedback](#confirmed-feedback) it also asks for the reason the report's followers are told. On an inbox with confirmed feedback, a spam verdict offers Confirm spam, which closes it, and Not spam, which is Triage again.
- **Make a ticket** (also `triage-promote TICKET_ID`) is offered on a needs-info, duplicate or already-exists verdict, a blocked promotion and a report that needs the owner; it asks first, then clears the report like Triage again and records your approval in the scheduler's own state, against the report's text as it stood. Nothing on the tracker ticket grants it, and an edit to the report afterwards voids it.

After Make a ticket, the next pass tells the run the owner decided the report becomes a ticket and that the reporter cannot be asked, and accepts only `actionable` or `spam` from it. Promotion then skips the checks that exist to ask the owner (validity and evidence, a named duplicate, research, security work and sensitive prose) and the daily limit, and still applies the injection check, the proposal lint and the safety review.

The promoted ticket says it was promoted by the owner's decision. Triage again or Close withdraws the approval.

The row's button reads by the result: Not a duplicate, Not in the code, Approve, or Create ticket anyway; Close reads Confirm duplicate on a duplicate.

A duplicate result links the ticket it names, which opens in the ticket panel, and the panel of an open report shows the result and the same decisions.

All three write only a report that is open in a configured inbox; Make a ticket also takes a confirmed duplicate back.

The Quota reserve override at the top of the page, shared with the Queue's start overrides and on by default, decides whether Triage again and Make a ticket run past the triage switch and the quota reserve the way the play button does; with it off, the report waits for the next pass the limits admit.

**In progress** lists the `working` reports, the running one first, and is hidden when empty; a duplicate still being checked keeps its decisions there.

The Queue page's **Reports** view holds each promoted ticket, as the scheduler last read it from the tracker, until a run launches, a queued run or chain takes it, or it leaves the ready statuses: Start, the report it came from, and the same start provider, limit overrides, order, search, filters and multi-select as its Sessions view; Start is disabled with the reason when the ticket's project is not configured or is disabled.

The Queue page's **Inbox** view (`/queue?origin=inbox`) lists the same `working` reports with their state (triaging, waiting, to promote, queued), the running one first, then oldest first, with the Queue's search, filters and order.

Each row's Run button (also `triage-run TICKET_ID`) triages or promotes that report now, alone, past the triage switch, the quota reserve and the inbox's daily promotion limit, whatever the start overrides say; an exhausted allowance and the safety review still apply, and a report that is triaging or waits for another report cannot be run.

**Matched tickets** lists each ticket in `triageMatches` with a link to every one of its reports, who confirmed each match, and Undo for it in the row's menu; searching for a report's key finds its ticket, and the section is hidden when empty.

**History** lists the recent results by report key and outcome, never the report's own title; a promoted result's tag opens its ticket.

Each inbox's line under Inboxes shows how many of its reports need you, its daily limit, and its queue in pipeline order; the play button beside it (also `triage-run`) starts one pass for the waiting reports now, past the triage switch, the quota reserve and the post-admission refresh wait but never on an exhausted allowance; the cog opens the triage switch (also `triage-pause` / `triage-resume`), each inbox's limit (Unlimited, Paused, or N per day) and the prompt file.

A start that does not go through is reported in the notification area. The Activity page can filter to triage events.
