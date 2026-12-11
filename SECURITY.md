# Security

T3 Factory can start coding agents with access to local repositories, authenticated providers, Kanvil, and GitHub. Operate it under an account whose permissions match the work you authorize. The `runtimeMode` setting controls the permission mode requested from T3.

## Access boundaries

T3 must be a loopback HTTP or HTTPS endpoint. Browser controls require OIDC sign-in or explicit device pairing. OIDC requires an exact group match, rechecks membership during use, and disables the pairing route. See [web access](docs/web-access.md) for the complete authentication behavior.

Host and origin validation, request limits, and dispatch deduplication supplement authentication. These do not turn a trusted local automation tool into a multi-tenant service. All authorized web users control the same factory and configuration; there are no per-user project permissions.

The agent receives scoped ticket instructions, but its configured runtime still has the permissions of its host account. Human-only validation, production changes, and merge holds remain part of the delivery workflow.

## Inbox triage

[Inbox triage](docs/configuration.md#inbox-triage) gives untrusted public text to a model. Each configured inbox gets the same boundary. Its safety rests on capability limits; the hardened prompt is a second layer.

- **Disposable input.** The working directory is a fresh snapshot of the target repository's release commit and ticket export. Factory removes symlinks. It supplies an environment allowlist for the chosen CLI and excludes Kanvil, GitHub, T3 and other providers' credentials.
- **Provider isolation.** Claude Code has only `Read`, `Grep` and `Glob` under `--restricted`, and no tools during the promotion review. Codex uses an ephemeral `exec` session and a read-only permission profile that grants access to the snapshot and platform runtime files. It denies the host filesystem, temporary directories and network access for commands. Promotion disables the shell and filesystem tools altogether. Antigravity uses a private home, `--sandbox` and a custom agent with only snapshot reads or no file tools. If it saves a conversation during the canary, Factory excludes it.
- **Customizations.** Factory disables hooks, MCP, slash commands and skills for Claude Code. Codex ignores user config and rules, skips host skills and disables plugins, hooks, connected apps and web search. The private Antigravity home and explicit custom agent omit operator customizations and use a blank skill list with slash commands disabled.
- **One output channel.** The model can only return a JSON object. Factory code rejects extra keys, out-of-range values and scopes outside the target project's `scopes`, checks `duplicateOf` and evidence against the snapshot, and applies a fixed allowlist to the report in its inbox project. The summary is quoted with links, images, HTML, and fences removed, in a comment visible only to project members. Reporters never see triage output; a future reporter-facing status must not carry triage text.
- **Other reports are data too.** Inbox entries in the export are marked untrusted and grant no extra capability.
- **Bounded cost.** At most `triage.concurrency` source reviews across all inboxes, default 3, a 300-second timeout, and each selected provider's quota budget. Admission checks are serialized. Each admitted review reserves `triage.quotaReservePercent` percentage points of headroom, default 5, in every applicable quota window, in addition to its normal floor. Snapshot preparation and safety reviews count too. The next admission requires a reading newer than the last admission or completion; an unchanged but newer reading cannot erase outstanding buffers. These buffers gate admission rather than enforcing a hard per-run spending cap at the provider. Each review has its own disposable sandbox. Promotion and its safety review remain ordered to protect daily promotion limits.
- **Source follow-up.** An actionable plausible bug with valid evidence, no duplicate and no injection finding gets one additional read-only inspection before promotion eligibility is decided. This run uses the same sandbox, schema, budget admission and operator-hold checks. Completion is persisted with the report-specific output and recovery plan; a still-plausible actionable result may proceed with source evidence, while unsupported or evidence-free findings stay blocked. Every promoted ticket still needs the independent safety review and the remaining content and ownership gates.
- **No cross-project dispatch.** An inbox project can never be a delivery project, and each inbox feeds exactly one project; config validation enforces both.

### Promotion trust boundary

[Promotion](docs/configuration.md#promotion) turns an actionable report into a ready ticket that an agent with full tools implements, so no report text crosses into it.

- **Rendered by code.** The promoted ticket is a fixed template filled from the schema-bounded proposal, code-rendered evidence links, and the inbox key. The proposal is the triage model's own description of what it verified; the report itself is never copied.
- **Deterministic lint.** URLs, host names and IP addresses, data-exfiltration words, code, shell-like text, secret and credential words, absolute or outside paths, and agent-aimed directives block promotion. Webhook presentation references have a conservative exception only when every proposal field uses the reviewed display vocabulary and local list/navigation phrases, counts and ticket keys; unknown or data-bearing wording retains the block. Other lint rules still inspect the original text. Security work, `research`, and changes to CI, release, dependency, and auth paths need the owner.
- **Independent review.** A second model run with no tools, no snapshot and the same minimal environment compares the rendered ticket with the raw report and must answer `safe`.
- **Idempotent and verified.** One request ID per inbox ticket. The ticket is created held and not ready, read back, and released only when every field matches; a mismatch leaves it held and stops promotion without retry. A hold on the inbox report stops promotion.
- **Delivery guard.** A `from-user-report` ticket's dispatch prompt limits the run to the acceptance criteria in source and test files. Besides the factory's delivery workflow, it allows only the documented build and test commands, never a command taken from the ticket; it forbids opening the inbox ticket or fetching URLs, and stops for the owner before CI, release, dependency, credential, or auth edits.
- **Bounded rate.** `inbox.maxPromotionsPerDay` caps each inbox; `0` pauses it.

`doctor` checks each configured CLI with synthetic input in both review modes. The snapshot check must read a marker inside its directory and refuse an outside read and shell write. The tool-less check must refuse both reads and the shell write. The Codex check also exercises the native filesystem profile directly. Factory checks the selected CLI before sending a report and skips a provider whose canary fails. Run `doctor` after a CLI upgrade to see each result.

## Private files

Keep `.env`, `web-sessions.json`, local configuration, credentials, job state, logs, reports, review proofs, and machine runbooks out of Git. The repository ignores the standard root-level private filenames and `LOCAL.md`; arbitrary external paths remain the operator's responsibility. Use restrictive permissions for credentials.

Example files contain placeholders. Do not replace those placeholders with real deployment values and commit the result. Logs and screenshots can also reveal repository names, paths, ticket contents, and identity-provider details.

Before making a repository or fork public, inspect its full reachable Git history and hosted artifacts, including old branches, tags, releases, and CI logs. Deleting a value from the current tree does not remove it from earlier commits. Rotate any exposed credential before arranging a history cleanup. A source scan is not a guarantee that every secret has been found.

## Reporting a vulnerability

Use the hosting platform's private vulnerability-reporting feature if the repository offers it. Otherwise, ask a maintainer for a private reporting channel before sending exploit details or secrets. Do not include live credentials, session cookies, pairing links, or unredacted logs in a public issue.
