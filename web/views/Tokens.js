// The Settings area's Tokens tab: one API token per MCP client, each able to call only the tools its permissions grant.
// Tokens are not config: every change is saved at once through /api/tokens, and a secret is shown only when it is made.
import { html, useEffect, useState } from "../lib/h.js";
import { api, post } from "../lib/api.js";
import { run, message, busy } from "../lib/store.js";
import { confirmAction } from "../lib/confirmation.js";
import { Button, Field, Input, Chips, Dialog, Empty, Section, Page, RowBody, RelativeTime } from "../ui/index.js";

// [permission, name, its chip's name and tooltip: the MCP tools it grants]
const PERMISSIONS = [["read", "Read", "Read: factory_status, get_ticket"], ["dispatch", "Dispatch", "Dispatch: dispatch"], ["stop", "Stop runs", "Stop runs: stop_run"], ["dismiss", "Dismiss runs", "Dismiss runs: dismiss_run"], ["plans", "Epic plans", "Epic plans: cancel_plan, order_plans"]];
const names = Object.fromEntries(PERMISSIONS.map(([value, name]) => [value, name]));

// A new token, or the name and permissions of an existing one.
function TokenDialog({ edit, onClose, onSaved }) {
  const [name, setName] = useState(edit.token?.name ?? "");
  const [permissions, setPermissions] = useState(edit.token?.permissions ?? []);
  const [errors, setErrors] = useState({});
  const save = () => run(async () => {
    try {
      const body = { name, permissions };
      const saved = edit.token ? await api(`/api/tokens/${edit.token.id}`, { method: "PUT", body: JSON.stringify(body) }) : await post("/api/tokens", body);
      onSaved(saved);
    } catch (error) {
      if (!error.fields) throw error;
      setErrors(error.fields);
    }
  });
  return html`<${Dialog} open onClose=${onClose} title=${edit.token ? `Edit ${edit.token.name}` : "Create a token"}
    actions=${html`<${Button} variant="ghost" onClick=${onClose}>Cancel<//><${Button} variant="primary" disabled=${busy.value || !name.trim()} onClick=${save}>${edit.token ? "Save" : "Create token"}<//>`}>
    <${Field} label="Name" hint="The client that uses it, such as a laptop or a CI job." error=${errors.name}><${Input} value=${name} maxlength="100" onChange=${setName} /><//>
    <${Field} group label="Permissions" hint="A token can call only the tools these grant. With none, it can list tools and call nothing." error=${errors.permissions}>
      <${Chips} label="Permissions" value=${permissions} onChange=${setPermissions} options=${PERMISSIONS} />
    <//>
  <//>`;
}

// A secret just made. Closing the dialog removes it from the page; Factory keeps only its hash.
function SecretDialog({ made, onClose }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made.secret);
      message("Copied. Paste it into the client's bearer token setting.");
    } catch {
      message("Copying is blocked here. Select the token and copy it by hand.", true);
    }
  };
  return html`<${Dialog} open onClose=${onClose} title=${`Token for ${made.token.name}`} actions=${html`<${Button} variant="primary" onClick=${onClose}>Done<//>`}>
    <p class="hint">Copy it now. It is not shown again; regenerate the token if it is lost.</p>
    <div class="token-secret">
      <input class="mono" readonly value=${made.secret} aria-label="Token secret" onFocus=${(e) => e.currentTarget.select()} />
      <${Button} icon="copy" label="Copy token" onClick=${copy} />
    </div>
  <//>`;
}

export function Tokens({ lead } = {}) {
  const [tokens, setTokens] = useState(null), [error, setError] = useState("");
  const [edit, setEdit] = useState(null), [made, setMade] = useState(null);
  const load = () => api("/api/tokens").then((list) => { setTokens(list); setError(""); }, (e) => setError(e.message));
  useEffect(() => { load(); }, []);
  const show = (result) => { setEdit(null); if (result.secret) setMade(result); else message(`${result.token.name} saved.`); load(); };
  const regenerate = (token) => confirmAction({ title: `Regenerate ${token.name}?`, message: "Its current secret stops working at once. Clients using it need the new one.", label: "Regenerate" },
    () => run(async () => show(await post(`/api/tokens/${token.id}/regenerate`, {}))));
  const revoke = (token) => confirmAction({ title: `Revoke ${token.name}?`, message: "Clients using it are refused at once. Its name can be used again.", label: "Revoke" },
    () => run(async () => { await api(`/api/tokens/${token.id}`, { method: "DELETE" }); await load(); message(`${token.name} revoked.`); }));
  return html`<${Page} class="settings-page" title="Settings" hint="Each MCP client connects to /mcp with its own token. A token cannot open this app or manage tokens."
    actions=${html`<${Button} variant="primary" size="sm" icon="plus" label="Create token" onClick=${() => setEdit({})} />`}>
    ${lead}
    ${edit && html`<${TokenDialog} edit=${edit} onClose=${() => setEdit(null)} onSaved=${show} />`}
    ${made && html`<${SecretDialog} made=${made} onClose=${() => setMade(null)} />`}
    <${Section} title="API tokens" count=${tokens?.length}>
      ${error ? html`<p class="tone-attention">${error}</p>`
        : !tokens ? html`<p class="muted">Loading…</p>`
        : !tokens.length ? html`<${Empty}>No tokens. Remote MCP clients are refused until you create one.<//>`
        : tokens.map((t) => html`<div class="release" key=${t.id}>
            <span><${RowBody} title=${html`<b>${t.name}</b>`}>${t.permissions.length ? t.permissions.map((p) => names[p] ?? p).join(", ") : "No permissions"}<//></span>
            <span class="release-state row-actions">
              <${Button} size="sm" icon="pencil" label=${`Edit ${t.name}`} onClick=${() => setEdit({ token: t })} />
              <${Button} size="sm" icon="sync" label=${`Regenerate ${t.name}`} disabled=${busy.value} onClick=${() => regenerate(t)} />
              <${Button} size="sm" variant="danger" icon="trash" label=${`Revoke ${t.name}`} disabled=${busy.value} onClick=${() => revoke(t)} />
            </span>
            <span class="release-versions">
              <span><small>created</small><${RelativeTime} at=${t.createdAt} /></span>
              <span><small>last used</small>${t.lastUsedAt ? html`<${RelativeTime} at=${t.lastUsedAt} />` : html`<span class="muted">never</span>`}</span>
            </span>
          </div>`)}
    <//>
  <//>`;
}
