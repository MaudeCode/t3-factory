# Web access

The web page controls the same Forge as the CLI. It can show provider status, pause or resume automation, dispatch a ticket, and edit models, budgets, projects, and discovery settings.

The backend binds to loopback by default. Choose how clients reach it and set `FORGE_PUBLIC_ORIGIN` to that exact browser origin. Host and origin checks reject unconfigured origins. Authentication settings are read at startup.

## OIDC sign-in

Set `FORGE_AUTH_MODE=oidc` in `.env`. Register a confidential authorization-code client with PKCE at your provider and configure:

| Setting | Value |
| --- | --- |
| Redirect URI | `https://YOUR_HOSTNAME/auth/callback` |
| Scopes | `openid profile email groups offline_access` |
| Allowed users | Restrict the client to the intended group at the provider |
| `OIDC_ISSUER` | Provider's HTTPS issuer URL |
| `OIDC_CLIENT_ID` / `OIDC_CLIENT_SECRET` | Client credentials |
| `OIDC_REQUIRED_GROUP` | Exact group name required in UserInfo's `groups` array |
| `OIDC_SESSION_HOURS` | Absolute Forge session lifetime, default 720 hours / 30 days |
| `OIDC_RECHECK_SECONDS` | Membership recheck interval while in use, default 60, maximum 300 seconds |

Pocket ID is a supported deployment option. Other OIDC providers must supply the same group claim and required protocol features; compatibility with every provider is not established.

A signed-out visitor goes straight to the provider: once the page's first session check returns 401, it opens `/auth/login` with the current path and query as `returnTo`, and a successful sign-in lands back on that page. Forge accepts only local paths that still begin with a single slash after URL normalization. Other destinations return to `/`. The page starts at most one sign-in per load. An authenticated visit, pairing mode, an unreachable server, and a session that expires while the page is open show the sign-in page instead. After the tab has started a sign-in or signed out, it waits for the Sign in with SSO button until a sign-in succeeds, so cancelling at the provider, a denied account, a failed callback, the browser's Back button or a reload cannot loop back to the provider. The hold lives in the tab's `sessionStorage`; a new tab or window signs in automatically again. In the iOS app this navigation starts the same system-browser handoff as the button.

Sign-in uses state, nonce, PKCE, token validation, and a browser-bound transaction cookie. The app checks group membership itself, in addition to the provider's client restrictions. Missing membership or revoked credentials invalidate the session. A temporary identity-provider failure blocks the request with a retryable error but keeps the session for recovery. Tokens stay on the server; the browser receives a Secure, HttpOnly session cookie. Access tokens can be refreshed within the absolute session lifetime.

OIDC mode disables pairing endpoints and rejects old pairing cookies. An incomplete configuration stops startup. Signing out removes the Forge session without signing the user out of other applications. Sessions survive web-service restarts in `<stateDir>/web-sessions.json`, a private mode-0600 file containing session credentials. Restored sessions recheck membership before granting access. Changing the OIDC settings or public origin invalidates stored sessions. Set the provider client's refresh-token lifetime to at least the desired Forge session lifetime; a short provider lifetime can require earlier sign-in.

### Returning from a system browser

In OIDC mode, `GET /api/auth` advertises `nativeHandoff: true`. A client can start the usual `/auth/login` flow in the system browser with a `native_challenge`. The challenge is the unpadded base64url SHA-256 digest of a fresh 43-character base64url verifier generated from 32 random bytes. The client keeps the verifier private and replaces any existing `native_challenge` before opening the browser. Forge rejects repeated challenges.

After the provider and group checks pass, Forge redirects to its fixed `house.thezoo.t3factory://sign-in` callback with the challenge as `state` and a one-use `code`. The client checks the callback and state, then posts `{"code":"…","verifier":"…"}` as JSON to `/api/auth/native/exchange` from the configured Forge origin. Success sets the usual HttpOnly session cookie and returns the original `returnTo` path. The first exchange consumes the code even if the verifier is wrong. Unused codes expire after 60 seconds. Restarting Forge clears pending handoffs.

## Away from the private network

A site on the home LAN or tailnet requires a route to that network. Forge keeps the current open page in memory, including unsaved settings. Browser assets can be cached, but the private state API uses `no-store` and Forge does not save an offline dashboard. Stored preferences and pending request IDs serve separate purposes.

If the browser goes offline or a state read fails, Forge shows a reconnect dialog. It keeps the current page behind the dialog and resumes after a successful state read or live snapshot. Even with Wi-Fi up, a silent live stream is checked after two missed heartbeat intervals plus a grace period. Reconnect to the home network or Tailscale; Retry connection asks for an immediate check, even when the browser still reports itself offline. The iPhone app also reconnects as soon as its network route changes. An expired session opens the normal sign-in page once the server answers.

## Sign-in limits

Pairing and native code exchanges allow 10 failures per client and 60 across the server in a rolling minute. Further attempts receive HTTP 429 until failures expire. For connections from `127.0.0.1`, `::1` or `::ffff:127.0.0.1`, Forge uses the last IP address in `X-Forwarded-For`. Configure a local proxy to append or overwrite that address with the client IP. For other peers or a missing or invalid final address, Forge uses the socket address.

## Device pairing

For a trusted private network without OIDC, explicitly choose `FORGE_AUTH_MODE=pairing` and set `FORGE_WEB_SESSION_SECRET` to at least 32 random characters. For example, generate a value locally with `openssl rand -hex 32` and save it only in `.env`.

After starting the service:

```sh
forge web-pair
```

Open the resulting one-use link within ten minutes. The device receives a 30-day HttpOnly session cookie. A pairing link grants control of Forge; treat it as a credential. Rotating the session secret invalidates paired sessions after restart.

Private HTTP origins are accepted in pairing mode, but HTTPS protects the session on the network. OIDC mode requires an HTTPS public origin.

## Connect a remote MCP client

Each MCP client signs in at `/mcp` with its own Forge API token. Create tokens in Settings → Tokens. Forge serves `/mcp` when the public origin is HTTPS, or HTTP on a loopback address for local development, and refuses every request with 401 until a token exists. A wrong, revoked or missing token gets 401; a request from a foreign `Origin` gets 403.

In a client that supports Streamable HTTP and bearer tokens, set the server URL to `https://forge.example.com/mcp`, using your actual Forge origin. Configure the client to send `Authorization: Bearer <token>` with every MCP request. The same URL works in OIDC and pairing deployments.

When moving Codex from stdio to a shared HTTP registration, replace the local stdio entry before enabling HTTP under the same name. Codex can merge the two configurations and reject startup. Verify the new registration in a fresh session by listing the Forge tools and running `forge_status`.

A token is `forge_` followed by 43 base64url characters. Forge stores only its SHA-256 hash and shows the secret once, when the token is created or regenerated. Logs show any such value as `[redacted token]`, and any token in the retired `t3f_` form, which no longer works. A token's row on the page shows its name, permissions, when it was created and when it was last used; use is recorded at most once a minute.

### Permissions

A new token can do nothing until it is granted permissions. Every token can list all the tools. A call to a tool its permissions do not grant returns an error result naming the missing permission.

| Permission | Tools |
|---|---|
| `read` | `forge_status`, `get_ticket`, [`run_timings`](development.md#query-run-timings-over-mcp) |
| `dispatch` | `dispatch`, `mark_phase` |
| `stop` | `stop_run` |
| `dismiss` | `dismiss_run` |
| `plans` | `cancel_plan`, `dismiss_plan_ticket`, `order_plans` |

Edit, Regenerate and Revoke are on each token's row. An edit applies on the token's next request. Regenerate keeps the token's ID, name and permissions and stops the old secret at once. Revoke stops the token at once; its name can be used again.

Remote dispatch uses automatic model selection and honors the scheduler's limits. HTTP MCP clients can start tickets, dependency chains and upstream reviews. For an Epic, send `{"epic":"epic-1","dryRun":true}` to preview it. Start the Epic from Forge because HTTP callers cannot prove their worktree. Owner-only model, provider and limit overrides are available through the local stdio server with its worktree checks. If the connection drops after sending a dispatch, check Forge status before submitting it again.

### Token API

Only the owner manages tokens: a signed-in session (OIDC or a paired device), or in pairing mode the `FORGE_WEB_SESSION_SECRET` bearer. An API token cannot manage tokens: it gets 403 on `/api/tokens` and everywhere else outside `/mcp`, and opens no web session or page.

- `GET /api/tokens` returns `{tokens, permissions}`: the active tokens with `id`, `name`, `permissions`, `createdAt` and `lastUsedAt`, never a hash or secret, and every permission with its `id`, `label` and the `tools` it grants.
- `POST /api/tokens` with `{name, permissions}` returns 201 with `{token, secret}`.
- `PUT /api/tokens/:id` replaces `name` and `permissions` and returns `{token}`.
- `POST /api/tokens/:id/regenerate` returns `{token, secret}`.
- `DELETE /api/tokens/:id` revokes the token and returns 204.

A name has 1 to 100 characters and is unique among active tokens; permissions are the names above. An invalid request returns 400 with `fields`, an error per field, such as `{"fields": {"name": "Another token has this name"}}`.

## HTTPS and DNS

You can use an existing reverse proxy. Route the configured hostname to the machine running Forge and proxy to `FORGE_WEB_HOST:FORGE_WEB_PORT`, preserving the original Host header. Keep the backend on loopback when the proxy runs on that machine. A private DNS record is enough for local access; external access is a separate networking decision.

The optional [Caddy template](../deploy/Caddyfile) uses a Cloudflare DNS challenge. It requires a Caddy binary with `dns.providers.cloudflare` and these environment values:

- `FORGE_HOSTNAME`: browser hostname, without a scheme or path.
- `FORGE_WEB_UPSTREAM`: backend address, usually `127.0.0.1:3848`.
- `CLOUDFLARE_API_TOKEN`: a DNS-challenge credential scoped to the relevant zone.
- `CADDY_BINARY`: executable path, or `caddy` if available on `PATH`.

```sh
node scripts/run-caddy.ts
```

The launcher reads `.env` without evaluating it as shell code. DNS challenges do not require a public inbound HTTP listener. Certificate issuance still needs DNS-provider and certificate-authority access. Manage Caddy with your own service manager if it should stay running; the Forge installers do not install Caddy or create DNS records. Other DNS providers need a different Caddy configuration.

The Forge server sends responses uncompressed; the proxy compresses them. The template's `encode zstd gzip` shrinks the stylesheet, the app modules and the large state, history and event-stream bodies, and Caddy flushes each event of the live stream as it is written. A deployment that uses its own Caddy site needs the same `encode zstd gzip` line ahead of `reverse_proxy`; another proxy needs its own compression setting.

### Follow a Mac's LAN address

For a Mac that changes networks, the optional DNS updater changes an existing UniFi A record to the active LAN IPv4 address. It does not require client devices to run VPN software. DNS does not create network routes: a client must still be able to reach the Mac's current network.

This requires the UniFi Network [DNS Policies API](https://developer.ui.com/network/v10.6.106/getdnspolicypage), an existing enabled A record, and an API key authorized to update it. Store the key in its own mode-0600 file owned by the user running Forge. The installer and updater check both the API key and `dns.json`. Each must be a regular file owned by the user running Forge, with no group or other permissions. Use an HTTPS API endpoint reachable from the networks the Mac uses. The UniFi cloud connector is an option when the local gateway API is not reachable from another network. TLS verification stays enabled; for a private certificate authority, set `NODE_EXTRA_CA_CERTS` before running the updater or its installer.

Create `~/.config/forge/dns.json` with mode `0600`, using the record's actual site and policy IDs:

```json
{
  "recordUrl": "https://gateway.example.com/proxy/network/integration/v1/sites/SITE_ID/dns/policies/POLICY_ID",
  "hostname": "forge.example.com",
  "apiKeyFile": "/absolute/path/to/unifi-api-key"
}
```

After installing the base Forge runtime, run and install the updater:

```sh
node scripts/update-dns.ts
node scripts/install-dns.ts
```

Both commands accept an absolute configuration path as their first argument. The installer reads `.env` for the service label, replaces only the updater's own script in the installed runtime, and installs a separate `.dns` LaunchAgent. It runs at login and checks every 30 seconds, including after wake. It does not restart the scheduler, website, or proxy. Logs are `~/Library/Logs/forge-dns.log` and `forge-dns-error.log`.

Each pass reads the current policy rather than trusting a saved address. It preserves the TTL, skips matching records, and confirms writes with another API read. It refuses a disabled record, a different hostname or record type, VPN addresses, and ambiguous interface aliases. With no active private LAN IPv4 address, or if the network changes during the read, it leaves DNS alone and retries on the next pass. Failures exit nonzero without logging credentials or response bodies. DNS caches can retain the previous address until its existing TTL expires; use a short TTL on this record if it must follow changes promptly.

## Install and verify

After the base scheduler setup and web environment configuration:

```sh
node scripts/install-web.ts
```

Visit `FORGE_PUBLIC_ORIGIN` and sign in or pair. Verify that an unauthenticated browser cannot read `/api/state`, that the intended group can sign in, and that a user outside that group is denied. In OIDC mode, `/api/pair` and pairing exchanges return 403.

The page saves settings through the CLI's validation and stale-edit checks. Manual runs retain the [dispatch guards](operations.md#manual-runs). Web dispatches have persistent request IDs; a lost response should be investigated in status before trying a different request.

### Ticket-launch links

Agents can link to `/start?ticket=APP-123` on `FORGE_PUBLIC_ORIGIN`, for example `https://forge.example/start?ticket=APP-123`. The link opens the existing manual-run form with the ticket selected and a **Start APP-123** button. Sign in or pair first when required; the ticket stays selected after authentication.

Opening the link, previewing it, reloading or using browser history never starts a run. Click Start to submit through the normal authenticated request queue. When all limits are overridden, review the target and confirm before the request is submitted. The form defaults to automatic model selection and the visible Override limits choices, all on. Only the ticket comes from the URL; readiness waivers, chain choices and merge permission cannot be supplied by a link. Missing, invalid or repeated ticket parameters require a valid ticket before submission. Pending or uncertain requests for the same ticket prevent another submission until their outcome is known or the request is explicitly dismissed.

The page retries a status read once after HTTP 502, 503, or 504, and handles empty or HTML proxy errors without losing the HTTP status. It never automatically resends a dispatch POST. Keep the proxy's upstream idle timeout shorter than the backend's keep-alive timeout; the Caddy template uses two seconds, below Node's five-second default.
