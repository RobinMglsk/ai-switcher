import { el, field, qrBox, secretBox } from "/ui.js";
import { createPasskey, getPasskey, passkeysSupported } from "/webauthn.js";

const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) }).then(async (r) => {
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
});

const term = (title, ...children) => el("div", { class: "term" }, el("div", { class: "term-bar" }, title), el("div", { class: "term-body stack" }, ...children));
const errorLine = () => el("p", { class: "error", role: "alert" });
const note = (text) => el("p", { class: "note" }, text);

/** Runs `fn`, shows its error in `box`, and keeps the button from being pressed twice. */
async function guarded(box, button, fn) {
  box.textContent = "";
  button.disabled = true;
  try {
    return await fn();
  } catch (e) {
    box.textContent = e.message;
  } finally {
    button.disabled = false;
  }
}

/** Recovery codes are shown once; the person must confirm they saved them before going on. */
export function recoveryCodesView(codes, onDone) {
  const ack = el("input", { type: "checkbox", id: "codes-ack" });
  const go = el("button", { type: "button", class: "btn btn-primary", disabled: true, onclick: onDone }, "Continue");
  ack.addEventListener("change", () => { go.disabled = !ack.checked; });
  return el("div", {},
    el("p", { class: "label" }, "recovery codes"),
    note("Each code works once, instead of the one-time code, if you lose your authenticator. They are shown only now."),
    secretBox(codes.join("\n"), { label: "copy all" }),
    el("div", { class: "row" }, ack, el("label", { for: "codes-ack" }, "I saved these codes somewhere safe")),
    go);
}

/** The setup key for an authenticator app, then the first code to prove it works. */
function otpSetup(start, onCode, box, submitLabel) {
  const code = field("one-time code from your app", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", pattern: "[0-9 ]{6,8}", required: true, maxlength: 8 });
  const submit = el("button", { type: "submit", class: "btn btn-primary" }, submitLabel);
  const form = el("form", { class: "stack" },
    note("Add this key to an authenticator app (1Password, Aegis, Google Authenticator, ...), then type the 6-digit code it shows."),
    qrBox(start.otpauthUrl),
    secretBox(start.secret, { label: "copy key" }),
    el("p", { class: "note" }, el("a", { href: start.otpauthUrl }, "Open in an authenticator app on this device")),
    code.row, submit);
  form.addEventListener("submit", (e) => { e.preventDefault(); guarded(box, submit, () => onCode(code.input.value.replace(/\s/g, ""))); });
  return form;
}

export function createAuth({ ctx }) {
  // ---- sign in ------------------------------------------------------------------------------------------------------
  function showLogin(root, session, { message = "", onLegacy } = {}) {
    const err = errorLine();
    err.textContent = message;
    const body = [];

    if (session.setupRequired) {
      body.push(el("div", { class: "alert", "data-kind": "warn" }, el("strong", {}, "no accounts yet"),
        "Run this on the server, then open the link it prints: ",
        el("code", {}, "docker exec ai-switch node --disable-warning=ExperimentalWarning dist/cli.js setup")));
    }

    if (session.methods.passkey && passkeysSupported()) {
      const btn = el("button", { type: "button", id: "login-passkey", class: "btn btn-primary" }, "Sign in with a passkey");
      btn.addEventListener("click", () => guarded(err, btn, async () => {
        const { challengeId, options } = await post("/auth/passkey/options");
        const response = await getPasskey(options);
        await post("/auth/passkey/verify", { challengeId, response });
        await ctx.signedIn();
      }));
      body.push(el("div", { class: "stack" }, el("p", { class: "label" }, "passkey"), btn));
    }

    const accounts = session.accounts !== false;
    const user = field("username", { type: "text", autocomplete: "username", required: true, maxlength: 64 });
    const pass = field("password", { type: "password", autocomplete: "current-password", required: true, maxlength: 256 });
    const otp = field("one-time code", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 40 });
    let recovery = false;
    const swap = el("button", { type: "button", class: "btn btn-ghost" }, "Use a recovery code instead");
    swap.addEventListener("click", () => {
      recovery = !recovery;
      otp.input.autocomplete = recovery ? "off" : "one-time-code";
      otp.input.inputMode = recovery ? "text" : "numeric";
      otp.row.querySelector("label").textContent = recovery ? "recovery code" : "one-time code";
      swap.textContent = recovery ? "Use the one-time code instead" : "Use a recovery code instead";
    });
    const submit = el("button", { type: "submit", class: "btn" }, "Sign in");
    const form = el("form", { id: "login-form", class: "stack" }, el("p", { class: "label" }, "password and one-time code"), user.row, pass.row, otp.row, el("div", { class: "row" }, submit, swap));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      guarded(err, submit, async () => {
        await post("/auth/password", { username: user.input.value.trim(), password: pass.input.value, ...(recovery ? { recovery: otp.input.value } : { otp: otp.input.value.replace(/\s/g, "") }) });
        await ctx.signedIn();
      });
    });
    if (accounts) body.push(form);

    if (session.legacyToken) {
      const token = field(accounts ? "shared token" : "bearer token", { id: "token", type: "password", autocomplete: "off", required: true });
      const go = el("button", { type: "submit", class: "btn btn-ghost" }, "Use token");
      const legacy = el("form", { class: "stack", id: accounts ? "legacy-form" : "login-form" }, token.row, go);
      legacy.addEventListener("submit", (e) => { e.preventDefault(); onLegacy(token.input.value.trim()); });
      body.push(accounts ? el("details", { class: "legacy" }, el("summary", {}, "Use the shared token (older setups)"), legacy) : legacy);
    }

    root.replaceChildren(term("auth", el("p", { class: "prompt" }, el("span", {}, "$"), " ai-switch login"), ...body, err));
    (session.methods.passkey && passkeysSupported() ? root.querySelector("#login-passkey") : accounts ? user.input : root.querySelector("input"))?.focus();
  }

  // ---- enrollment link ----------------------------------------------------------------------------------------------
  async function showEnroll(root, token) {
    const err = errorLine();
    let info;
    try {
      info = await fetch(`/auth/invite/${encodeURIComponent(token)}`).then(async (r) => {
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
        return d;
      });
    } catch (e) {
      root.replaceChildren(term("enroll", el("p", { class: "error", role: "alert" }, e.message), el("p", {}, el("a", { href: "/" }, "Go to the sign-in page"))));
      return;
    }
    const base = `/auth/invite/${encodeURIComponent(token)}`;
    const user = info.username === null ? field("choose a username", { type: "text", autocomplete: "username", required: true, minlength: 2, maxlength: 64 }) : null;
    const heading = info.purpose === "reset" ? `Set up ${info.username} again` : info.username === null ? "Create the first administrator" : `Welcome, ${info.username}`;
    const body = el("div", { class: "stack" });
    const finish = () => { history.replaceState(null, "", "/"); return ctx.signedIn(); };

    const options = [];
    if (ctx.session().methods.passkey && passkeysSupported()) {
      const btn = el("button", { type: "button", id: "enroll-passkey", class: "btn btn-primary" }, "Create a passkey");
      btn.addEventListener("click", () => guarded(err, btn, async () => {
        const { challengeId, options: opts } = await post(`${base}/passkey/options`, user ? { username: user.input.value.trim() } : {});
        const response = await createPasskey(opts);
        await post(`${base}/passkey/verify`, { challengeId, response, name: "first passkey" });
        body.replaceChildren(el("p", {}, "Your passkey is saved. Add a second device or a recovery option on the Account page, so a lost phone does not lock you out."), el("button", { type: "button", class: "btn btn-primary", onclick: finish }, "Continue"));
      }));
      options.push(el("div", { class: "stack" }, el("p", { class: "label" }, "recommended"), el("p", { class: "note" }, "A passkey is stored on your phone, laptop or security key and unlocked with your fingerprint, face or PIN."), btn));
    }

    const pw = field("password (12 characters or more)", { type: "password", autocomplete: "new-password", required: true, minlength: 12, maxlength: 200 });
    const pw2 = field("repeat the password", { type: "password", autocomplete: "new-password", required: true, minlength: 12, maxlength: 200 });
    const next = el("button", { type: "submit", class: "btn" }, "Continue with a password");
    const pwForm = el("form", { class: "stack", id: "enroll-password-form" }, el("p", { class: "label" }, "or a password and a one-time code"), pw.row, pw2.row, next);
    pwForm.addEventListener("submit", (e) => {
      e.preventDefault();
      if (pw.input.value !== pw2.input.value) { err.textContent = "the two passwords differ"; return; }
      guarded(err, next, async () => {
        const start = await post(`${base}/start`, { password: pw.input.value, ...(user ? { username: user.input.value.trim() } : {}) });
        body.replaceChildren(otpSetup(start, async (code) => {
          const done = await post(`${base}/finish`, { code });
          body.replaceChildren(recoveryCodesView(done.recoveryCodes, finish));
        }, err, "Finish"));
      });
    });
    options.push(pwForm);

    body.append(...(user ? [user.row] : []), ...options);
    root.replaceChildren(term("enroll", el("h2", {}, heading), note(`Role: ${info.role}. This link works once and expires.`), body, err));
  }

  // ---- OAuth consent ------------------------------------------------------------------------------------------------
  async function showConsent(root) {
    const params = Object.fromEntries(new URLSearchParams(location.search));
    const err = errorLine();
    let info;
    try {
      info = await ctx.api(`/api/oauth/authorization${location.search}`);
    } catch (e) {
      root.replaceChildren(term("authorize", el("p", { class: "error", role: "alert" }, e.message), el("p", {}, el("a", { href: "/" }, "Back to ai-switch"))));
      return;
    }
    const boxes = info.requested.map((s) => {
      const ok = info.grantable.includes(s);
      const cb = el("input", { type: "checkbox", id: `scope-${s}`, value: s, checked: ok, disabled: !ok });
      return { s, cb, row: el("div", { class: "row" }, cb, el("label", { for: `scope-${s}` }, SCOPE_TEXT[s] ?? s, ok ? "" : " (your role cannot grant this)")) };
    });
    const approve = el("button", { type: "button", id: "consent-approve", class: "btn btn-primary" }, "Approve");
    const deny = el("button", { type: "button", id: "consent-deny", class: "btn" }, "Deny");
    approve.addEventListener("click", () => guarded(err, approve, async () => {
      const chosen = boxes.filter((b) => b.cb.checked).map((b) => b.s);
      if (chosen.length === 0) throw new Error("choose at least one permission");
      const r = await ctx.api("/api/oauth/consent", "POST", { ...params, chosen });
      location.assign(r.redirectTo);
    }));
    deny.addEventListener("click", () => location.assign(info.denyUrl));
    root.replaceChildren(term("authorize",
      el("h2", {}, `"${info.client.name}" wants to use ai-switch as ${ctx.session().user.username}`),
      el("p", {}, "It will send you back to ", el("strong", {}, info.redirectHost), "."),
      el("div", { class: "alert", "data-kind": "warn" }, el("strong", {}, "check this"), "Anyone on your network can register an app under any name. Approve only if you just started this from your own tool."),
      el("p", { class: "label" }, "it may"), ...boxes.map((b) => b.row),
      el("div", { class: "row" }, approve, deny), err));
  }

  return { showLogin, showEnroll, showConsent };
}

const SCOPE_TEXT = {
  "ai-switch:read": "see status, logs, models and presets",
  "ai-switch:operate": "switch modes, start and stop services, download models, edit presets",
  "ai-switch:delete": "delete model files",
};

// ---- step-up: confirm it is really you before a sensitive action ---------------------------------------------------------
/** Resolves once the session is freshly confirmed; rejects when cancelled. */
export function stepUpDialog({ methods, hasPasskey, hasPassword }) {
  return new Promise((resolve, reject) => {
    const dlg = el("dialog", { class: "modal", "aria-labelledby": "stepup-title" });
    const err = errorLine();
    const close = (ok, e) => { dlg.close(); dlg.remove(); ok ? resolve() : reject(e ?? new Error("cancelled")); };
    const parts = [];
    if (hasPasskey && methods.passkey && passkeysSupported()) {
      const btn = el("button", { type: "button", id: "stepup-passkey", class: "btn btn-primary" }, "Confirm with passkey");
      btn.addEventListener("click", () => guarded(err, btn, async () => {
        const { challengeId, options } = await post("/auth/passkey/step-up/options");
        const response = await getPasskey(options);
        await post("/auth/passkey/step-up/verify", { challengeId, response });
        close(true);
      }));
      parts.push(btn);
    }
    if (hasPassword) {
      const pass = field("password", { type: "password", autocomplete: "current-password", required: true });
      const otp = field("one-time code", { type: "text", inputmode: "numeric", autocomplete: "one-time-code", required: true, maxlength: 12 });
      const go = el("button", { type: "submit", class: "btn btn-primary" }, "Confirm");
      const form = el("form", { class: "stack", id: "stepup-form" }, pass.row, otp.row, go);
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        guarded(err, go, async () => {
          await post("/auth/step-up", { password: pass.input.value, otp: otp.input.value.replace(/\s/g, "") });
          close(true);
        });
      });
      parts.push(form);
    }
    if (parts.length === 0) parts.push(el("p", {}, "No way to confirm is set up for this account."));
    dlg.append(el("div", { class: "term" }, el("div", { class: "term-bar" }, "confirm it is you"), el("div", { class: "term-body stack" },
      el("h2", { id: "stepup-title" }, "Confirm it is you"), el("p", { class: "note" }, "This action needs a fresh confirmation."), ...parts, err,
      el("button", { type: "button", class: "btn btn-ghost", onclick: () => close(false) }, "Cancel"))));
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(false); });
    document.body.append(dlg);
    dlg.showModal();
    (dlg.querySelector("#stepup-passkey") ?? dlg.querySelector("input"))?.focus();
  });
}
