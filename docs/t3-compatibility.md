# T3 compatibility

The runtime contract Forge depends on, and how it uses T3 Code to launch, watch, stop and clean up runs.

## Agent runtime

The scheduler and service consume `Runtime` in `src/runtime.ts`. It supplies project and provider catalogs, immutable run snapshots, conversation reads, change notifications, and workspace controls. Runtime implementations interpret their own protocol and classify each run as `executing`, `waiting-on-human`, `settled`, or `orphaned`. Monitor expiry, local commands and personal provider activity have separate queries because they affect scheduling in different ways. The runtime registry selects the implementation from `runtime.kind` and provides its display name, prompt wording and milestone receiver.

A prepared launch checks its connection before submission. Forge assigns the job's run identity and branch and persists its opaque launch command before calling the runtime. The launch receipt returns that identity, the branch and any worktree path known to the runtime. Live snapshots confirm ownership and liveness even if the launch reply was lost. Cleanup still requires a fresh runtime-owned idle check before changing a binding or removing a workspace.

Quota reporting is optional. A runtime without a quota reader supplies a provider catalog and uses the configured simultaneous-run limit without quota windows. A runtime with a quota reader retains the existing refresh, reservation and allowance checks. Missing or unusable readings in T3 still fail closed. [Inbox triage](triage-internals.md#inbox-triage) starts the provider CLIs itself, so it requires a quota reader to protect that usage.

## Required T3 APIs

The integration uses application APIs that can change between T3 builds. Matching the T3 product name or having a provider signed in is not enough. The current client speaks T3 orchestration protocol v2 and requires:

- The `x-t3-orchestration-protocol: 2` header on every HTTP request, and `orchestrationProtocol=2` on the WebSocket URL.
- Authenticated HTTP snapshots from `/api/orchestration/shell` and `/api/orchestration/threads/<id>/bounded`.
- WebSocket tickets from `/api/auth/websocket-ticket` and the `/ws` endpoint.
- Effect RPC methods `server.probe`, `server.getConfig`, `server.refreshProviders`, `subscribeServerConfig`, `orchestration.subscribeShell`, `orchestration.launchThread`, `orchestration.dispatchCommand`, `subscribeTerminalMetadata` (stream; the first event is a terminal snapshot), and `terminal.close`.
- The `terminal:read` scope on the scheduler credential for `subscribeTerminalMetadata`, and `terminal:operate` for `terminal.close`. Without `terminal:read`, workspace cleanup stops with `EnvironmentAuthorizationError`.
- Provider model metadata and usage windows with timestamps, remaining-window information, and reset times.
- Thread launch input and the public `run.interrupt`, `thread.pull-request.watch` and `message.dispatch` commands compatible with the payloads in `src/t3/clients.ts`.

T3 hosts that predate protocol negotiation (v1) are not supported. When T3 rejects the protocol header, the client reads `/.well-known/t3/environment` and reports `T3 orchestration protocol mismatch` with the version the server requires.

Dispatch launches a thread over RPC with a `worktree` workspace strategy. T3 creates the worktree from the project's workspace root, which must match the configured `repoPath`, and runs the project's setup script. The plain HTTP dispatcher does not prepare worktrees. Each launch also names a T3 thread group (Labs → Thread groups; T3 ignores it while the setting is off). A run joins a group named after its project, and a ticket started by a running Epic joins `Epic: <project> <first 8 characters of the Epic ID>` instead.

Group IDs are hashed from the project and Epic, so every later run rejoins the same group. The scheduler validates the fields it consumes and stops affected dispatches when the contract is incompatible. It does not edit T3's database or fall back to driving its UI.

RPC preflight uses the cheap `server.probe` handshake and checks physical socket state before reservation. If the socket fails to open or closes with the probe reply, preflight can try once more with a fresh ticket and connection before submission. The Effect transport never reconnects itself with a consumed ticket URL. Submitted mutations are never replayed, and shutdown retains ownership until accepted calls settle.

`test/native-rpc.test.ts` exercises rejected upgrades, the native open timeout and a dropped mutation reply over a real local WebSocket. Local fixtures prove these boundaries, not the cause of a historical T3 server stall. Deployment validation must measure request receipt to native thread creation separately from model startup; a withheld-launch benchmark proves only the selected-ticket preparation path.

Run `doctor` against your actual T3 build before enabling automatic work. Live verification requires your own credentials and configured projects; keep those outside tracked files.

## Run state

Liveness comes from each v2 thread's `status` (its latest run), `activeRunId`, `pendingRuntimeRequest`, and `pendingBackgroundTasks`. Only a pending human-facing request, such as an approval or question, means the thread is waiting for a person. `dynamic_tool_call` and `auth_refresh` requests are internal work and retain execution capacity. A `waiting` status without a human-facing request also retains capacity until T3 settles the handoff, without adding a "needs you" event. Unknown request kinds remain human-facing.

Background tasks of kind `monitor`, including pull request watches, are passive monitoring, and kind `command` is a local process; any other kind, including unknown kinds, is active worker execution. An active run whose provider sessions are all `stopped` or `error`, on a thread unchanged for 30 minutes, is orphaned and does not count as executing. Human-facing requests and fresh runs are excluded from the probe; old internal requests and requestless waiting runs remain eligible. Detection reads `runs` and `providerSessions` from `/api/orchestration/threads/<id>/bounded`; a failed or ambiguous read keeps the run executing.

Command tasks do not count as provider execution or extend personal activity, but unfinished running jobs waiting on local commands or non-PR monitors still retain their provider and label slots, because local work uses this machine and command notifications resume them without another admission check. Only a settled turn waiting exclusively on a watched pull request's checks and review frees implementation capacity (`waitingOnChecks` in `src/reconcile.ts`). T3 normally resumes the session directly. For a [missed terminal CI result](development.md#pr-watches-and-publication), Forge can also send an automated notice to the same waiting thread with `start_immediately`. The notice never steers an active run or grants approval. Forge checks the fresh runtime snapshot again at reservation and counts resumed work before launching another job.

Verified completion and human-input waits release those reservations. A settled turn that yields to pending commands without a report is an unfinished background wait (`commandWait` in `src/t3/run.ts`): the commands' completion notification resumes the same job, so reconciliation keeps it `running` with reason `Waiting for background commands`, journals no "needs you", and retains its claim and workspace. A missing report authorizes no Stop, cleanup or redispatch. An awaiting-human report written before the job resumed from waiting, or before the latest user message, has been answered and does not describe the wait; the job records `resumedAt` when it sees that resume.

Any other report goes through the usual verifier: valid complete or no-work reports finish the job despite leftover commands, explicit awaiting-human reports wait for a person, and invalid, mismatched or unverifiable reports keep their diagnostic. A turn that ended (`latestRunCompletedAt`) less than `TURN_END_GRACE_MS` (60 seconds) ago without a report stays `running`: T3 lists a provider's background work only once the run settles, and a provider can start its next turn seconds later, so the first reconciliation after the grace decides.

Stopped and orphaned runs, and a turn whose command roster has emptied without a report, then surface the missing-report diagnostic. Human requests, runtime handoffs and non-command workers retain their existing protection. Passive monitors still use the monitoring timeout; a mixed monitor/command roster never authorizes timeout cancellation. A watched pull request whose watch reports `checksPending` is progressing (`checksRunning` in `src/t3/run.ts`): its monitor never expires, so it keeps watching without holding a slot and is never stopped as stalled, and the admission fingerprint includes the flag so CI finishing re-evaluates the slot. T3 wakes the thread when those checks finish, and that turn restarts the idle clock.

### Provider authentication

Forge checks a failed shell turn or its matching settlement milestone against the provider catalog. A signed-out instance or an authentication error in `lastErrorCode` or `lastError` opens a [sign-in hold](development.md#provider-sign-in). Concurrent generic failures alone can also mean a transport outage and keep the ordinary missing-report path.

The same enabled, installed instance must report `ready` and `auth.status` of `authenticated` after signing out. When only the turn indicated expiry, the provider's `checkedAt` must advance. Recovery uses `message.dispatch` in the original thread, once per job, without changing the model, workspace or approvals. Human requests, current reports, stopped or settled threads and ticket holds prevent recovery.

## Stopping runs

Stop is shared by operator requests, stalled-monitor recovery, and verified-completion monitor cleanup through `T3.stop`. It reads fresh bounded control state, interrupts the newest preparing, starting, running, or waiting run with `holdQueue: true`, or the latest settled run when provider background tasks or active background turn items remain. Queued runs, persistent dynamic tools, rolled-back items, and inactive provider rosters do not supply work to interrupt. With no owning run it disables visible linked PR watches; no work is a successful no-op. It uses the public RPC commands, never internal `thread.stop`, provider-session detachment, or queue resumption.

Mutation failures propagate without retry; callers retain ownership until T3 confirms the outcome. Protocol fixtures validate emitted commands at the fake public RPC boundary.

Command cleanup extends the existing workspace-maintenance step and T3 stop helper. It validates the job report through the same completion verifier as reconciliation, including Done and merged delivery evidence even when a dismissed job's commands have already exited, then checks a fresh bounded projection and shell before interruption. Queued runs, pending requests, new user messages, non-command turn items or provider tasks, active subagents, changed ownership, shared bindings, and changed Git/report evidence hold cleanup.

Persisted todo-list items are passive plan display, so their item status alone does not block verified cleanup. User messages after the report was written hold cleanup even when a dismissed job is only now being verified. The job's durable `commandStop` distinguishes requested, uncertain and confirmed outcomes. A request is saved before dispatch and is not resent while commands remain, including after restart. Confirmation requires a later empty roster; terminal and process-CWD guards still apply before removal.

Tests in `policy`, `monitor`, `workspace-cleanup`, and `service` use isolated fixtures, including deferred Stop and injected races.

## Live feeds and caching

The persistent service multiplexes shell and provider feeds with RPC calls on one connected socket. Shell snapshots and sequenced entity changes replace repeated whole-shell HTTP reads; multiple entity changes may share a sequence. Snapshots marked with `resolvedRepositoryIdentityRoots` are partial project enrichment: merge their projects without replacing threads, removing unrelated projects or advancing the application cursor. Disconnects, incompatible events and credential changes invalidate the affected projection. Cold or disconnected reads use the authoritative snapshot path. Old-run orphan detection stays in bounded background batches; an unconfirmed run remains busy.

The cleanup catalog and activity marker pruning can share an archive-inclusive inventory after a full shell snapshot explicitly supplies the archive. A sequence gap, invalidation or missing baseline forces HTTP until a complete baseline returns. Ownership and removal checks retain their authoritative reads.

Connected shell reads share immutable entities instead of repeatedly deep-copying the complete shell on the service event loop. Updates replace the affected entity and array, preserving snapshots already held by other readers. Callers that need to edit a thread must copy it first, as workspace cleanup already does. Orphan annotations share a reader view until the shell or a verdict changes. Unchanged threads retain their runtime runs and ticket matches across updates. A parent resolves child activity against the snapshot being read.

Provider catalogs are frozen on receipt. Ordinary live projection reads share a credential file check for up to 250 ms. Credential expiry is checked on every read, and fresh shell reads, RPC submissions and launch preflight verify the file directly. Desktop links share a successful environment lookup until the runtime settings change. Active milestone streams share one configuration check every 15 seconds and renew their own grants independently.

Ticket references are indexed once per immutable shell snapshot and grouped by project. Inventory and final duplicate checks use the same matcher and index. Mutable inputs retain the per-thread predicate, whose text cache invalidates when title or branch changes. Case, digit boundaries, overlapping keys, leading zeros and subagent exclusion preserve the existing matching contract. Weak caches do not retain retired snapshots.

Ordinary shell and provider fallback reads share an unfinished request even after its one-second cache age expires. Cache expiry applies only after settlement; explicit freshness requirements, shell invalidation and credential rotation retain their existing fences. `test/protocol.test.ts` covers both slow-read boundaries and expiry after settlement, alongside the live-stream, reconnect and cancellation contracts.

## Provider allowance

Connected provider snapshots may authorize a start within the configured quota age, provided they postdate the latest reservation on that instance. A reservation made during final checks restarts validation, even with a connected stream. A forced probe can supply a fresh reading while the stream still shows the same pre-reservation snapshot. A live exhaustion update blocks submission. Cold or stale quota refreshes target `server.refreshProviders({ instanceId, workspaceSnapshotsOnDemand: true })` and, for Codex and legacy servers, consume its compact reply.

Claude serves usage from a capability probe cached for five minutes, so a forced refresh of an instance last seen as `claudeAgent` adds `refreshModels: true`, the request that invalidates that cache; it costs a model-manifest refresh and rediscovery for the selected instance, so ordinary warm reads, Codex, Antigravity and not-yet-seen instances never send it.

Antigravity enforces a five-minute cooldown on ordinary refreshes (even with `refreshModels: true`) and clears it only on `limitsOnly: true, fresh: true`, which returns `{ providers: [] }` while the usage probe finishes asynchronously; when an Antigravity instance already has a `usageLimits` reading, forced refreshes send `limitsOnly: true, fresh: true`, whereas an instance observed without `usageLimits` keeps the non-`limitsOnly` targeted refresh so T3's `canRefreshUsage` guard does not skip initial probing.

When `limitsOnly` returns an empty provider list or an Antigravity refresh has not yet settled a fresh `usageLimits` reading, the client waits up to a bounded 10 s deadline (aborted immediately on cancellation or `T3.close()`), waking on `subscribeServerConfig` `providerStatuses` pushes when connected or polling `server.getConfig` every 200 ms on non-persistent clients, and settling immediately on non-ready status, `needsUsageAccess`, missing instance or authoritative non-`probeFailed` unavailability. An empty refresh result at the deadline leaves the live provider catalog intact. Legacy non-empty provider replies are consumed directly without polling.

Timestamps and quota validation remain authoritative; two failed probes fail the read. `test/quota-refresh.test.ts` models both T3's Claude cache and Antigravity's throttled asynchronous refresh over RPC.

Claude accounts may report a five-hour window plus weekly windows, or only weekly windows. The shared quota evaluator requires the general weekly window and applies the five-hour constraint only when T3 reports it. Every reported shared window must be unique and valid. Omission never fabricates unused allowance, and a malformed reported window still fails validation. Weekly reserves, minimums, model-specific pools, freshness and reservation checks retain their existing behavior.

`test/policy.test.ts` and `test/routing.test.ts` cover both account shapes and switching between them. Web and native allowance displays select the newest provider snapshot by `capturedAt`, including when a historical decision still has an older five-hour reading. Capacity hides five-hour controls when the known snapshot omits that window, without clearing its saved reserve settings. Before any reading, the existing controls remain available.

`capacityTests.allowances()` in `test/browser/capacity.html` verifies Capacity and the dashboard at desktop and phone widths; the native queue fixture covers snapshot selection.

The T3 client keeps the newest well-formed reading per provider instance, credential and account (`auth.email` and `workspaceId`), with its original capture time. Absent, `probeFailed`, malformed, future-dated or older readings never replace it; a newer restrictive reading does. When a read fails, or a live reading is stale, the shared evaluator may serve that retained reading, marked `retained`, but only if it passes the same age, readiness, model, window, reservation and exhaustion checks against the latest reply. A not-ready provider, another account or an authoritative unavailable reason such as `unsupported` is never overridden. Nothing is persisted, so a restart retains nothing and persisted status is display only.

A failed refresh reports to the service even when a transport or identity error leaves no snapshot. A read served from the retained reading also reports the failure. `FactoryService` runs one recovery lifecycle per provider instance: retries after 1, 2, 5 and 10 seconds, then every 30 seconds, each a targeted `refreshQuota`. Reports from timers, streams and foreground reads join the running lifecycle, and its retry is never overlapped. A fresh reading, from the retry or any forced read, ends the lifecycle and wakes the ticket, chain and upstream admission lanes, which keep their pauses, limits and reservation checks; failed manual requests and uncertain launches are not replayed.

Replacing the T3 connection or shutting down disposes the lifecycles. The ordinary `quota.maxAgeSeconds / 2` cadence is unchanged. `test/backend-concurrency.test.ts` covers the schedule with fake timers.

Background allowance refresh also reevaluates live provider and model reasons through the shared model evaluator. Every preset on an instance uses the same snapshot, including model-specific windows. Recovery works while automation is paused, capacity is Off or models are manual-only. It retains current capacity, idle, admission and model constraints; a healthy allowance alone never authorizes a start. Failed refreshes retain the previous allowance and its original `capturedAt` alongside the active `quotaError`. Provider publications share a per-provider revision with admission, and connected updates and configuration identity are checked before publication, so an older completion cannot replace newer status.

Historical manual requests, scoped decisions and journal entries remain unchanged. `test/quota-refresh.test.ts` covers recovery, retained cache, independent failures, reload and delayed completions using temporary state and synthetic providers.

## Completed workspaces

Completed-workspace cleanup closes the completed thread's idle T3 terminals with `terminal.close`, always passing `terminalId` and `deleteHistory: false`. It never closes a terminal that is starting or running a command, or one owned by another thread. It also requires `lsof` to verify process working directories. If the terminal snapshot or that check is unavailable or fails, the workspace is preserved. Daemons an agent left behind in a finished worktree (dev servers and their sidecars, reparented to launchd) are the one kind of process cleanup stops itself: once every other check has passed, `reapOrphans` sends them SIGTERM and the process check runs again; a process with a live parent still holds the worktree. Workspace metadata updates use the expected worktree path to prevent changing a different binding.

Removal is local, not a T3 RPC: `removeWorkspace` renames the directory to a hidden `.<name>.removing-*` sibling, prunes the Git registration, and deletes the moved tree in a detached `rm`. The rename is atomic and instant, so a timeout, restart or crash never leaves a half-deleted tree, and the catalog sees the worktree gone at once while space is reclaimed in the background. Two states an interrupted removal used to leave are disposable rather than blockers: a worktree whose only status entries are deleted tracked files (`inspectWorkspace` counts them as `deleted`, and `dirtyEntries` is the shared status read every pre-removal guard uses), and a present but unregistered directory without its `.git` link (`leftover`).

A leftover is removable only with durable evidence that Forge assigned the path (`inspectWorkspace`'s `assigned`: the job's own record in automatic cleanup, a recorded job for the path in `inspectCleanup`); Git only starts deleting a clean tree, so what such a removal leaves behind is not work, while an unassigned directory without Git metadata is simply not a worktree and stays untouched.
