# Development

Use Node.js 24.13 or later. TypeScript runs directly in Node. `npm run check` checks types without emitting a build, then runs the two source checks described under [Testing](#testing).

Browser modules use `allowJs`. When TypeScript code starts using a formatter, declare its signature in `web/lib/format.d.ts`. Re-export typed helpers and literal tables there from `#format-runtime`, a type-checking alias for the JavaScript file itself. Runtime imports still use `web/lib/format.js`. The assertion in `test/format-types.ts` checks that declared values exist in JavaScript and flags untyped exports, arguments and results.

```sh
npm ci
npm run check
npm test
npx playwright install chromium webkit
npm run test:browser
```

`package.json` keeps `private: true` to prevent accidental npm publication. This is a source-installed application.

## Guides

| Guide | Contents |
| --- | --- |
| [Web architecture](web-architecture.md) | Pages, routing, live state, layout, shared controls and the browser fixtures |
| [Scheduler internals](scheduler-internals.md) | Admission, chains, Epic plans, the journal, the MCP server, time reports and cleanup |
| [T3 compatibility](t3-compatibility.md) | The runtime contract, required T3 APIs, run state and provider allowance |
| [Triage internals](triage-internals.md) | Inbox triage providers and tests, and session ticket collection |
| [iOS client](ios-client.md) | The iPhone app, its tests and TestFlight publication |

## Testing

GitHub Actions runs `npm run check`, the suite and the browser fixtures on Linux for every PR head and every push to main. A new push cancels the PR's earlier run; every commit on main finishes its own. CI uses fixture-owned temporary state and never deploys or reads production credentials.

`npm run check` also runs:

- `scripts/check-hygiene.ts`, which refuses a test that races its result against a timer (await the operation while the work it must not wait for stays held) or sleeps for a fixed time, anywhere under `test/`. A file that must poll on a real timer is listed there with its reason. It also refuses browser JavaScript that does not parse or that imports a file that is not there.
- `scripts/vendor-web.ts --check`, which refuses `web/vendor/` files, or an `icons.js` version in `web/ui/primitives.js`, that differ from what the installed packages give.

Tests use fixtures and temporary state. They cover quota policy, provider routing, ownership, manual dispatch, monitoring, reopened tickets, merge approval, the journal, web authentication, the web app's live stream, and the Inbox triage sandbox. They do not require production credentials or prove compatibility with a live T3 build.

- CI repair tests (`test/repair.test.ts`) put a fake `gh` on `PATH` that answers workflow-run lists, run jobs and pull request reads by workflow, run and number, and fails any other call; each rule that holds a failed run back has a test that fails without it.
- Upstream review tests (`test/upstream.test.ts`) put `test/fixtures/upstream-gh.cjs` on `PATH` as `gh`; it lists releases and answers the GraphQL release comparison from a synthetic commit graph, including releases behind, identical to or diverged from the watermark, lists no open pull requests for the project, and fails any other call.
- Browser fixtures under `test/browser` mount the real pages with synthetic data, and `npm run test:browser` runs them all. [Web architecture](web-architecture.md#browser-fixtures) covers the runners and names the fixture and checks for each page.
- [Triage tests](triage-internals.md#triage-tests) never run a live model.
- `npm test` runs test files side by side but the tests inside a file one after another, so give a slow area its own file. A fixture that needs a Git repository builds it once per file with `gitTemplate` (`test/git-template.ts`) and copies it for each test.
- Set up a scheduler test with the helpers in `test/test-env.ts`, which `test/dispatch-fixture.ts` re-exports: `createTempDir`, `createTempGitRepo`, `createTestConfig`, `installTestConfig`, `installFakeGh`, `setEnv` and `quotaWindows`. Each undoes itself when the test ends, passed or failed. Close a store or service with `onCleanup` instead of `t.after`, so it closes before its directory is removed. A new required setting needs its test default only in `createTestConfig`.
- `test/runtime-boundary.test.ts` checks for cycles of relative imports in `src/**/*.ts` and `web/**/*.js`, including re-exports and literal dynamic imports. Only the registry and adapter may import T3 protocol code.
- `test/docs.test.ts` checks every relative link and heading anchor in the root and `docs/` Markdown files, and that `config.example.jsonc` shows every setting and stays valid.

When two stores open a rollback-journal database together, SQLite can refuse a lock upgrade immediately. Forge retries the switch to WAL on `SQLITE_BUSY` for up to 60 seconds. The [state store](scheduler-internals.md#state-store) tests in `test/store.test.ts` force this collision with a real writer lock.

### Provider sign-in

A failed turn without a current report can signal authentication loss before the turn-end grace expires. Reconciliation groups those failures by driver and instance. The first batch opens a durable hold and journals `provider.auth_expired` with the instance, affected jobs and a fixed summary. Raw provider errors stay out of the journal. Cowtail sends one `alert` per hold, with `cowtail.events.providerAuth` defaulting to `now`. See [phone notifications](operations.md#phone-notifications-through-cowtail).

Automatic selection and final reservation both check the hold. A healthy provider reading clears it and journals `provider.auth_restored`. Recovery checks the ticket, current report and fresh thread state before sending one continuation in the existing workspace. The attempt is recorded before the RPC. An uncertain reply requires inspection in T3.

## Merge queue timing

The `merge-queue` bucket measures each stay in GitHub’s merge queue, including checks on the merge group. The PR timeline supplies entry, removal and merge events. A removal ends one attempt and a later entry starts another. An open attempt ends at the run boundary. The [time report](operations.md#time-reports) gives overlapping PR check time priority over merge queue time and shows the full duration of each activity in its totals.

## Run timing

The [timeline collector](scheduler-internals.md#run-timeline) checks project patterns first. Its defaults recognize npm, pnpm and Yarn test and build scripts with optional `run` and script suffixes such as `pnpm test:focus` and `yarn run build:web`. It matches T3 background command notifications across history pages and reads compatible runner phase durations before workspace cleanup.

Use `node --test test/timeline.test.ts test/time-report.test.ts` to check command classification, background completion, runner receipts and [time report](operations.md#time-reports) persistence. Both normal completion and T3 settlement write the report. A dismissed job keeps its own dismissal timestamp so cleanup still verifies its completion evidence.

### Query run timings over MCP

Use `run_timings` over stdio or with the HTTP `read` permission. For example, to find the five finished runs that spent the most wall-clock time in the merge queue, send this argument object.

```json
{"project":"example/app","state":"finished","hasTiming":true,"sortBy":"bucket","sortBucket":"merge-queue","limit":5}
```

- Filter by `project` (tracker project ID, ticket prefix or `owner/repo`), `ticket` (such as `APP-42`), `jobId`, `kind`, `hasTiming` or `hasPhaseMarks`. The inclusive `since` and `until` bounds apply to creation time and take ISO timestamps with a time zone.
- `state` defaults to `all`. Use `active` for dispatching, running and waiting jobs, `finished` for complete and dismissed jobs, or any one of those five states. A dismissal ends the clock at `dismissedAt` if the run has no completion timestamp. Older finished runs missing both timestamps contribute zero elapsed time. Active runs use the query time.
- `sortBy` defaults to `createdAt`. It also accepts `completedAt`, `elapsedMs`, `bucket` with `sortBucket`, or `phase` with `sortPhase`. Missing bucket or phase durations count as zero. `order` defaults to `desc` and accepts `asc`. Page with `offset` (default 0) and `limit` (1–100, default 25).

`total` and `aggregate` cover every match before paging. Each aggregate row gives milliseconds and a fractional `share` of its own breakdown. `wallClock` sums [saved time reports](operations.md#time-reports) for the current completion. `phaseDurations` covers all matching runs, including time before the first mark (`pre-mark`) and repeated visits to a phase.

Forge keeps phase timestamps when the journal rolls over and reads input requests and failed turns from durable milestone receipts. If the start of a run was already missing, `historyComplete` is false. The interval before the earliest surviving mark is `unknown` and the counts reflect available evidence. A run with incomplete history and no surviving marks matches neither value of `hasPhaseMarks`.

Each row in `runs` includes the job and thread IDs, project name and ID, ticket key, kind, state, timestamps, elapsed milliseconds, PR URLs, failed turn and input request counts, ordered `phaseMarks`, `phaseDurationsMs` and `wallClock`. Without a current report, `hasTiming` is false and `wallClock` is empty. Set `includeActivity` to true to add overlapping activity totals and counts, or null when unavailable. The tool omits commands, phase keys, raw journal payloads and collector errors.

## PR watches and publication

The service reconciles native watch changes against the current GitHub check rollup. The existing maintenance pass also checks an unchanged watch after a minute in case a transition was missed. A successful required Actions check or `CI Gate` belongs to one repository, PR number, head SHA, workflow run ID and attempt. A draft result cannot satisfy a later ready run. Forge checks the waiting thread again before sending a notice and records delivery only after T3 accepts it. `test/pr-watch.test.ts` exercises this path with synthetic T3 and GitHub responses.

The notice resumes the worker. Before merge or enqueue, the worker must refresh the ready run, unresolved discussions, reviews, device evidence or exemption, local results, holds and release freeze. It binds the operation to the verified head SHA, using `expectedHeadOid` for a queue.

From the worktree, refresh the release branch and check the full outgoing range before every push, including after a reword. Use your repository and release branch in these examples.

```sh
git fetch origin main
forge verify-commits origin/main
# Push the verified head, then immediately check the same commits on GitHub.
forge verify-commits origin/main example/app
```

Both forms require each author and committer to match Git's configured name and email and run `git verify-commit` on every outgoing commit. Configure the SSH allowed signers file or the GPG keyring before publishing. The second form also requires GitHub to return the same SHA and a verified signature for each commit. A failure stops publication. `test/git-verify.test.ts` signs disposable commits with a fixture key and supplies the hosted verification responses locally.

## File overlap in automatic dispatch

Forge looks for concrete source and configuration filenames in each ticket's title, description and acceptance criteria. It checks active jobs in the same project and tickets already selected in the batch. When a worktree is readable, Forge adds the files from `git diff --name-only origin/main...HEAD` using the project's configured base branch. A missing checkout or base ref leaves the ticket evidence in place.

A bare `View.swift` matches `App/View.swift`, while `App/View.swift` and `Tests/View.swift` are distinct. Globs and URLs do not reserve files. A skip records `overlapping-active-work`, the active ticket and the shared paths. Forge tries the next eligible ticket immediately. Manual dispatch bypasses this check. The automatic delivery prompt asks workers to update the branch once before final focused validation and queue entry, or earlier for a blocking conflict.

## Source layout

| File or directory | Responsibility |
| --- | --- |
| `src/main.ts` | CLI entry point and process lifecycle |
| `src/env.ts`, `src/names.ts` | Loading `.env` before anything else runs; Forge's folder, service, log, command, setting and token names, the check for an installation from before v0.45.0, and the retired token prefix that logs still hide |
| `src/version.ts` | The running version, from the runtime's `VERSION` file or Git |
| `src/config.ts`, `src/settings.ts` | Configuration validation and edits |
| `src/config-migration.ts` | Legacy configuration keys shared by loading and editing |
| `src/migration.ts`, `src/imported-tickets.ts` | Kaneo state migration and the import footer that identifies a migrated ticket |
| `src/scheduler.ts` | Dispatch, admission checks, provider capacity and quota refresh. Also re-exports the scheduler API for existing callers |
| `src/git-verify.ts` | Shared repository reads, commit signature, pull request and release verification, and branch evidence for duplicate detection |
| `src/watches.ts` | Ready PR gates, upstream release comparisons, failed workflow watches and their status rows |
| `src/reconcile.ts` | Reconciliation of runtime runs with jobs and completion reports, phase marks, stops and dismissal |
| `src/provider-auth.ts` | Provider sign-in holds, grouped notifications and bounded recovery |
| `src/inventory.ts` | Personal activity and idle deadlines, ticket eligibility, dependency checks and the Up next queue |
| `src/plans.ts` | Blocker chains, Epic plans, queued starts, ordering and overrides. The scheduler passes its dispatch functions to `createPlanRunner` so plan starts use the same admission checks |
| `src/status.ts` | On-demand status fields, cached snapshots and triage projections |
| `src/completion.ts` | Completion reports and the evidence required to close a job or clean up its workspace |
| `src/log.ts` | Event logging, quiet decisions and error redaction |
| `src/service.ts`, `src/control.ts` | The long-lived scheduler, its triggers, and the control socket |
| `src/manual-request.ts`, `src/operations.ts` | Manual requests, their recovery after a restart, and the saved request record that the web app, CLI and scheduler share |
| `src/hold-answer.ts` | The owner's answer to a ticket's hold, from dialog to run |
| `src/read-context.ts` | Deadlines, cancellation and phase-labelled failures for external reads |
| `src/models.ts`, `src/policy.ts` | Quota and eligibility decisions |
| `src/runtime.ts`, `src/runtimes.ts` | Agent runtime contract and the registry that selects its implementation |
| `src/t3/clients.ts`, `src/t3/rpc.ts` | T3 Code client lifecycle, authentication, HTTP and RPC |
| `src/t3/shell-projection.ts`, `src/t3/run.ts` | Shell snapshots, live updates, admission revisions and mapping threads to runtime runs |
| `src/t3/conversation.ts` | Session, message, history and turn item reads |
| `src/t3/milestones.ts`, `src/t3/milestone-grant.ts` | T3 milestone integration |
| `src/tracker.ts` | The tracker boundary: `Tracker`, its optional capabilities, and the tracker-neutral `Ticket` |
| `src/kanvil.ts`, `src/trackers.ts` | The Kanvil tracker, and the registry that opens the configured tracker and supplies its prompt rules |
| `src/ticket-detail.ts` | The allowlisted ticket and Epic reads behind the side panel, `forge ticket` and `forge epic` |
| `src/github-client.ts` | Service-owned GitHub connection: open PR reads and a PR's check, status, comment and review timeline |
| `src/store.ts` | SQLite connection ownership, queries and writes |
| `src/store-types.ts` | Persisted jobs, plans, events, sessions, decisions, operations and cleanup records |
| `src/store-schema.ts` | SQLite setup, migrations, triggers and indexed expressions shared with queries |
| `src/prompts.ts`, `src/codex-approval.ts` | Agent reporting and merge authorization |
| `src/workspace.ts`, `src/cleanup.ts` | Worktree inspection and removal, completed job cleanup, the cleanup catalog and operator actions |
| `src/session-tickets.ts` | Collection of tickets that T3 sessions report creating, and the Session tickets list |
| `src/triage.ts` | Inbox snapshots, triage runs and admission, queue projections and owner decisions. See the [triage module map](triage-internals.md#inbox-triage) |
| `src/triage-lint.ts`, `src/triage-repro.ts`, `src/triage-promote.ts`, `src/triage-matches.ts` | Proposal and comment checks, reproduction URL review, ticket promotion and match confirmation |
| `src/triage-report.ts`, `src/triage-review.ts`, `src/triage-sandbox.ts`, `src/triage-feedback.ts`, `src/triage-releases.ts` | Shared report state and writes, review admission, sandboxed provider CLIs, feedback and release history |
| `src/timeline.ts`, `src/time-report.ts` | A run's local activity, hosted CI, merge queue and hosted review intervals, and the time report built from them |
| `src/cowtail.ts` | Phone notifications from journal events |
| `src/web.ts` | HTTP server, JSON routes, typed scheduler commands and CLI fallback |
| `src/web-auth.ts`, `src/oidc.ts` | Host and origin checks, pairing, sessions, OIDC, native sign-in and API tokens |
| `src/web-stream.ts` | Live state snapshots, per-page deltas, shared store watch and event stream heartbeats |
| `src/web-static.ts` | Static assets, cache headers, ETags and stylesheet versioning |
| `src/mcp.ts` | Shared Forge tools and their stdio and Streamable HTTP transports |
| `src/tokens.ts` | Forge API tokens for `/mcp`: hashes, permissions and last use |
| `web/lib/store.js` | Public exports shared by the web app, the iPhone rail and the browser fixtures |
| `web/lib/state.js` | Shared signals, status snapshots and deltas, on-demand sections and run history |
| `web/lib/config-draft.js` | Saved and editable settings, change counts, model options and project edits |
| `web/lib/operations.js` | Persisted dispatch and cleanup requests, sequential sending and recovery |
| `web/lib/connection.js` | Sign-in, the event stream, reconnects and fallback reads |
| `web/lib/actions.js` | API mutations and the shared busy and error handling for actions |
| `web/` | Browser interface. `web/lib/format.js` also holds the vocabulary `src/` shares with it: providers, difficulties, priorities, ticket statuses, limits, stream reasons, quota holds, hold and cleanup reason codes, close reasons, Cowtail urgencies and the ticket-key patterns. Add a value there, not in a second list |
| `web/components/` | Lists, filters, start controls, provider meters and details shared across pages. These compose `web/ui/` controls and use `web/lib/` without importing views |
| `ios/` | iPhone app |
| `prompts/` | Prompts that ship with the code: inbox triage, CI repair and reconcile runs |
| `scripts/`, `deploy/` | macOS installation, the source checks, vendoring, and the optional proxy launcher |

The optional LAN DNS updater lives in `scripts/update-dns.ts`, separate from scheduler configuration and lifecycle. `test/dns.test.ts` covers changing LAN addresses, offline and mid-read transitions, policy identity, failed writes, and credential transport. Its installer reuses `scripts/launchd.ts`; see [web access](web-access.md#follow-a-macs-lan-address) for the private configuration.

## T3 compatibility

Forge calls T3 application APIs that can change between builds. [T3 compatibility](t3-compatibility.md) lists the ones it requires.

## Changes and review

Keep runtime behavior documented in the relevant guide and examples aligned with the configuration schema. Use generic fixture names, domains, and paths. Review changes before committing, and run type checks and relevant tests for code changes.

Documentation changes need link and example validation, not live ticket dispatches. Keep installation separate from development: the installers restart services and copy the runtime, so they are deployment commands rather than build checks.

`LOCAL.md` may contain private deployment instructions for a particular checkout. It is ignored by Git and is not distributed to contributors.

## Releases

Releases follow the tag-last contract in `RELEASES.md` of `MaudeCode/.github`. Start one by dispatching `.github/workflows/release.yml` on `main` with a `tag` such as `v1.2.3` and, optionally, the `sha` of a later `main` commit; Pipeline's `cut_release` does this. The workflow reuses the commit's passed `ci.yml` Checks or runs them, then creates the tag and a GitHub release with generated notes. Nothing else is published: a Mac with the deploy LaunchAgent ([setup](setup.md#deploy-releases-automatically)) installs the new tag within five minutes. `test/deploy.test.ts` runs `scripts/deploy.ts` against a local remote to prove it installs the newest stable tag once.
