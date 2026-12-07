import { confirmButton, el, field, fmtAgo, fmtTime, qrBox, secretBox } from "/ui.js";
import { createPasskey, passkeysSupported } from "/webauthn.js";
import { recoveryCodesView } from "/auth.js";

const SCOPE_LABELS = [["ai-switch:read", "read"], ["ai-switch:operate", "operate"], ["ai-switch:delete", "delete models"]];

/** The Account tab: passkeys, password sign-in, recovery codes, sessions, API tokens and connected apps. */
export function createAccount({ ctx }) {
  const root = document.getElementById("account");
  let revealed = null; // a secret shown once (new token, recovery codes): survives re-renders until dismissed

  const say = (msg, kind = "ok") => ctx.toast(msg, kind);
  const section = (title, comment, ...children) => el("section", { class: "block" }, el("div", { class: "section-head" }, el("h2", {}, title), comment ? el("p", { class: "comment" }, comment) : ""), ...children);
  const row = (...children) => el("div", { class: "list-row" }, ...children);
  const act = (fn) => async () => { try { await fn(); } catch (e) { if (e.message !== "auth" && e.message !== "cancelled") say(e.message, "error"); } };

  async function load() {
    const [acct, tokens, apps] = await Promise.all([ctx.api("/api/account"), ctx.api("/api/account/tokens"), ctx.api("/api/account/authorizations")]);
    render(acct, tokens.tokens, apps.authorizations);
  }

  function render(acct, tokens, apps) {
    const blocks = [];
    if (revealed) blocks.push(revealed);

    blocks.push(section("Account", "", el("p", {}, el("strong", {}, acct.user.username), ` · ${acct.user.role}`)));

    // passkeys
    if (acct.passkeysAvailable) {
      const name = field("name for this device", { type: "text", maxlength: 40, placeholder: "laptop, phone, security key" });
      const add = el("button", { type: "button", id: "passkey-add", class: "btn" }, "Add a passkey");
      add.addEventListener("click", act(async () => {
        const { challengeId, options } = await ctx.api("/api/account/passkeys/options", "POST");
        const response = await createPasskey(options);
        await ctx.api("/api/account/passkeys/verify", "POST", { challengeId, response, name: name.input.value.trim() || undefined });
        say("passkey added");
        await load();
      }));
      blocks.push(section("Passkeys", passkeysSupported() ? "unlock with fingerprint, face or PIN" : "this browser cannot create passkeys",
        ...acct.passkeys.map((p) => row(el("span", {}, el("strong", {}, p.name), ` · added ${fmtTime(p.createdAt)} · used ${fmtAgo(p.lastUsedAt)}`, p.backedUp ? " · synced" : ""),
          confirmButton({ label: "Remove", confirmLabel: "Really remove?", onConfirm: act(async () => { await ctx.api(`/api/account/passkeys/${p.id}`, "DELETE"); say("passkey removed"); await load(); }) }))),
        acct.passkeys.length === 0 ? el("p", { class: "note" }, "No passkeys yet.") : "",
        passkeysSupported() ? el("div", { class: "row" }, name.row, add) : ""));
    }

    // password + code
    if (acct.passwordLogin) {
      const cur = field("current password", { type: "password", autocomplete: "current-password", required: true });
      const otp = field("one-time code", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 12 });
      const next = field("new password (12 characters or more)", { type: "password", autocomplete: "new-password", required: true, minlength: 12, maxlength: 200 });
      const go = el("button", { type: "submit", class: "btn" }, "Change password");
      const form = el("form", { class: "stack", id: "password-form" }, cur.row, otp.row, next.row, go);
      form.addEventListener("submit", (e) => { e.preventDefault(); act(async () => {
        await ctx.api("/api/account/password", "POST", { current: cur.input.value, otp: otp.input.value.replace(/\s/g, ""), next: next.input.value });
        say("password changed; your other sessions were signed out");
        await load();
      })(); });
      blocks.push(section("Password and one-time code", `${acct.recoveryCodesLeft} recovery codes left`, form,
        acct.passkeys.length > 0 ? confirmButton({ label: "Remove password sign-in", confirmLabel: "Really remove?", onConfirm: act(async () => { await ctx.api("/api/account/password-login", "DELETE"); say("password sign-in removed"); await load(); }) }) : el("p", { class: "note" }, "Add a passkey before you can remove password sign-in."),
        confirmButton({ label: "New recovery codes", confirmLabel: "Replace the old ones?", className: "btn", onConfirm: act(async () => {
          const r = await ctx.api("/api/account/recovery-codes", "POST");
          revealed = section("New recovery codes", "the old ones no longer work", recoveryCodesView(r.codes, () => { revealed = null; load(); }));
          await load();
        }) })));
    } else {
      const pass = field("password (12 characters or more)", { type: "password", autocomplete: "new-password", required: true, minlength: 12, maxlength: 200 });
      const go = el("button", { type: "submit", class: "btn" }, "Add password sign-in");
      const form = el("form", { class: "stack", id: "add-password-form" }, pass.row, go);
      form.addEventListener("submit", (e) => { e.preventDefault(); act(async () => {
        const start = await ctx.api("/api/account/password-login/start", "POST", { password: pass.input.value });
        const code = field("one-time code from your app", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 12 });
        const fin = el("form", { class: "stack" }, el("p", { class: "note" }, "Add this key to an authenticator app, then type the code."), qrBox(start.otpauthUrl), secretBox(start.secret, { label: "copy key" }), code.row, el("button", { type: "submit", class: "btn btn-primary" }, "Finish"));
        fin.addEventListener("submit", (ev) => { ev.preventDefault(); act(async () => {
          const r = await ctx.api("/api/account/password-login/finish", "POST", { code: code.input.value.replace(/\s/g, "") });
          revealed = section("Recovery codes", "shown once", recoveryCodesView(r.recoveryCodes, () => { revealed = null; load(); }));
          await load();
        })(); });
        form.replaceWith(fin);
      })(); });
      blocks.push(section("Password and one-time code", "not set up on this account", el("p", { class: "note" }, "Optional second way to sign in, always with a one-time code."), form));
    }

    // sessions
    blocks.push(section("Sessions", "where you are signed in",
      ...acct.sessions.map((s) => row(el("span", {}, el("strong", {}, s.current ? "this session" : s.method), ` · ${s.ip ?? "unknown address"} · ${fmtAgo(s.lastSeenAt)}`, el("br"), el("span", { class: "muted" }, (s.userAgent ?? "").slice(0, 80))),
        s.current ? "" : el("button", { type: "button", class: "btn", onclick: act(async () => { await ctx.api(`/api/account/sessions/${s.id}`, "DELETE"); await load(); }) }, "Sign out"))),
      acct.sessions.length > 1 ? el("button", { type: "button", class: "btn", onclick: act(async () => { const r = await ctx.api("/api/account/sessions", "DELETE"); say(`${r.ended} other sessions signed out`); await load(); }) }, "Sign out everywhere else") : ""));

    // API tokens
    const tname = field("name", { type: "text", required: true, maxlength: 40, placeholder: "ci, curl, home-assistant" });
    const days = field("lasts (days)", { type: "number", min: 1, max: 365, value: "90" });
    const scopeBoxes = SCOPE_LABELS.map(([s, label]) => ({ s, cb: el("input", { type: "checkbox", id: `tok-${s}`, checked: s === "ai-switch:read" }), label }));
    const create = el("button", { type: "submit", class: "btn" }, "Create token");
    const tform = el("form", { class: "stack", id: "token-form" }, tname.row, days.row,
      el("div", { class: "field" }, el("span", { class: "label" }, "may"), ...scopeBoxes.map((b) => el("div", { class: "row" }, b.cb, el("label", { for: `tok-${b.s}` }, b.label)))), create);
    tform.addEventListener("submit", (e) => { e.preventDefault(); act(async () => {
      const r = await ctx.api("/api/account/tokens", "POST", { name: tname.input.value.trim(), scopes: scopeBoxes.filter((b) => b.cb.checked).map((b) => b.s), days: Number(days.input.value) || undefined });
      revealed = section("New API token", "copy it now: it is never shown again", secretBox(r.token), el("button", { type: "button", class: "btn", onclick: () => { revealed = null; load(); } }, "I copied it"));
      await load();
    })(); });
    blocks.push(section("API tokens", "for scripts and curl",
      ...tokens.map((t) => row(el("span", {}, el("strong", {}, t.name), t.disabledAt ? " (disabled)" : "", ` · ${t.scopes.map((s) => s.replace("ai-switch:", "")).join(", ")} · expires ${fmtTime(t.expiresAt)} · used ${fmtAgo(t.lastUsedAt)}${t.lastUsedIp ? ` from ${t.lastUsedIp}` : ""}`),
        el("button", { type: "button", class: "btn", onclick: act(async () => { await ctx.api(`/api/account/tokens/${t.id}/${t.disabledAt ? "enable" : "disable"}`, "POST"); await load(); }) }, t.disabledAt ? "Enable" : "Disable"),
        confirmButton({ label: "Revoke", confirmLabel: "Really revoke?", onConfirm: act(async () => { await ctx.api(`/api/account/tokens/${t.id}`, "DELETE"); await load(); }) }))),
      tokens.length === 0 ? el("p", { class: "note" }, "No tokens.") : "", tform));

    // connected apps
    blocks.push(section("Connected apps", "MCP clients you approved (sign-in with OAuth)",
      ...apps.map((a) => row(el("span", {}, el("strong", {}, a.client), ` · ${a.scopes.map((s) => s.replace("ai-switch:", "")).join(", ")} · connected ${fmtTime(a.createdAt)} · used ${fmtAgo(a.lastUsedAt)}`),
        confirmButton({ label: "Disconnect", confirmLabel: "Really disconnect?", onConfirm: act(async () => { await ctx.api(`/api/account/authorizations/${a.id}`, "DELETE"); await load(); }) }))),
      apps.length === 0 ? el("p", { class: "note" }, "No apps connected.") : "",
      el("p", { class: "note" }, "Connect Claude Code: ", el("code", {}, `claude mcp add --transport http ai-switch ${location.origin}/mcp`), " then run /mcp in Claude Code and choose Authenticate.")));

    root.replaceChildren(...blocks);
  }

  return { show: load, hide() { revealed = null; } };
}
