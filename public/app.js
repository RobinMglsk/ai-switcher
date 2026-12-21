import { el, meter } from "/ui.js";
import { renderHistory } from "/history.js";
import { createModels } from "/models.js";
import { createAuth, stepUpDialog } from "/auth.js";
import { createAccount } from "/account.js";
import { createAudit, createUsers } from "/admin.js";

const LEGACY_KEY = "ai-switch-token"; // only used while the server still accepts the shared token
const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const SECTIONS = ["login", "enroll", "consent", "dash", "models", "account", "users", "audit"];

let legacyToken = localStorage.getItem(LEGACY_KEY) || "";
let session = null; // answer of GET /auth/session
let mode = "anon"; // anon | session | legacy
let pollTimer = null;
let working = false; // a switch/action request is in flight
let lastStatus = null;
let readOnly = false; // viewers can look but not touch
const openLogs = new Set(); // container names whose log panel is open
const logText = new Map(); // container name -> last fetched log text

// ---- theme (the no-flash bootstrap is in theme.js) ----
const THEMES = ["dark", "light", "auto"];
const store = (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } };

function applyTheme(mode) {
  const light = mode === "light" || (mode === "auto" && matchMedia("(prefers-color-scheme: light)").matches);
  root.dataset.theme = mode;
  root.dataset.themeResolved = light ? "light" : "dark";
  $("theme").textContent = mode[0].toUpperCase() + mode.slice(1);
}
$("theme").addEventListener("click", () => {
  const next = THEMES[(THEMES.indexOf(root.dataset.theme) + 1) % THEMES.length];
  store("mglsk-theme", next);
  applyTheme(next);
});
matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
  if (root.dataset.theme === "auto") applyTheme("auto");
});
applyTheme(root.dataset.theme || "dark");

// ---- messages ----
let toastTimer = null;
function toast(msg, kind = "ok") {
  const box = $("toast");
  clearTimeout(toastTimer);
  box.hidden = !msg;
  box.dataset.kind = kind;
  box.replaceChildren(...(msg ? [el("strong", {}, kind === "error" ? "error" : "done"), msg] : []));
  if (msg && kind !== "error") toastTimer = setTimeout(() => { box.hidden = true; }, 5000);
}

// ---- api ----
async function api(path, method = "GET", body, retried = false) {
  const headers = {};
  if (legacyToken && mode === "legacy") headers.authorization = `Bearer ${legacyToken}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 401 || res.status === 429) {
    await showLogin(res.status === 429 ? "too many attempts, wait a minute." : mode === "legacy" ? "token rejected." : "your session ended: sign in again.");
    throw new Error("auth");
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.error === "step_up_required" && !retried) {
    await confirmIdentity();
    return api(path, method, body, true);
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Fetch a file (a backup) with the same sign-in and step-up handling as api(), and hand it to the browser as a download. */
async function download(path, retried = false) {
  const headers = {};
  if (legacyToken && mode === "legacy") headers.authorization = `Bearer ${legacyToken}`;
  const res = await fetch(path, { headers });
  if (res.status === 401 || res.status === 429) {
    await showLogin(res.status === 429 ? "too many attempts, wait a minute." : mode === "legacy" ? "token rejected." : "your session ended: sign in again.");
    throw new Error("auth");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    if (res.status === 403 && data.error === "step_up_required" && !retried) {
      await confirmIdentity();
      return download(path, true);
    }
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? "download";
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return name;
}

async function confirmIdentity() {
  const a = await fetch("/api/account").then((r) => r.json());
  await stepUpDialog({ methods: session.methods, hasPasskey: (a.passkeys ?? []).length > 0, hasPassword: a.passwordLogin === true });
}

const ctx = { api, download, toast, session: () => session, signedIn: () => boot() };
const auth = createAuth({ ctx });

/** The sign-in state. A server without an `auth` block has no accounts: it only knows the shared token. */
async function loadSession() {
  try {
    const r = await fetch("/auth/session");
    if (r.status === 404 || r.status === 401) return { authenticated: false, methods: { password: false, passkey: false }, setupRequired: false, legacyToken: true, accounts: false };
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

// ---- views ----
function show(...visible) {
  for (const id of SECTIONS) $(id).hidden = !visible.includes(id);
}

function stopWork() {
  clearInterval(pollTimer);
  models.reset();
  account.hide();
  users.hide();
}

async function showLogin(message = "") {
  stopWork();
  $("tabs").hidden = true;
  $("who").hidden = true;
  $("logout").hidden = true;
  mode = "anon";
  if (!session || message) session = (await loadSession()) ?? { methods: { password: false, passkey: false }, setupRequired: false, legacyToken: true, accounts: false };
  show("login");
  auth.showLogin($("login"), session, {
    message,
    onLegacy: (t) => { legacyToken = t; localStorage.setItem(LEGACY_KEY, t); boot(); },
  });
}

// ---- tabs ----
const models = createModels({ api });
const account = createAccount({ ctx });
const users = createUsers({ ctx });
const audit = createAudit({ ctx });
const TABS = {
  services: { label: "Services", section: "dash" },
  models: { label: "Models", section: "models", enter: () => models.show(), leave: () => models.hide() },
  account: { label: "Account", section: "account", enter: () => account.show(), leave: () => account.hide() },
  users: { label: "Users", section: "users", enter: () => users.show(), leave: () => users.hide() },
  audit: { label: "Audit", section: "audit", enter: () => audit.show(), leave: () => audit.hide() },
};
let available = ["services"];
let tab = "services";

function buildTabs() {
  const nav = $("tabs");
  nav.hidden = available.length < 2;
  nav.replaceChildren(...available.map((id) => el("button", { id: `tab-${id}`, class: "tab", role: "tab", type: "button", "aria-selected": String(id === tab), "aria-controls": TABS[id].section, tabindex: id === tab ? "0" : "-1", onclick: () => setTab(id) }, TABS[id].label)));
}

function setTab(next) {
  const prev = TABS[tab];
  tab = available.includes(next) ? next : "services";
  prev?.leave?.();
  show(TABS[tab].section);
  for (const id of available) {
    const b = $(`tab-${id}`);
    if (b) { b.setAttribute("aria-selected", String(id === tab)); b.tabIndex = id === tab ? 0 : -1; }
  }
  const hash = tab === "services" ? "" : `#${tab}`;
  if (location.hash !== hash) history.replaceState(null, "", location.pathname + location.search + hash);
  TABS[tab].enter?.()?.catch?.((e) => { if (e.message !== "auth" && e.message !== "cancelled") toast(e.message, "error"); });
}
$("tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const next = available[(available.indexOf(tab) + (e.key === "ArrowRight" ? 1 : available.length - 1)) % available.length];
  setTab(next);
  $(`tab-${next}`).focus();
});

function say(msg, kind = "warn") {
  const box = $("message");
  box.hidden = !msg;
  box.dataset.kind = kind;
  box.replaceChildren(...(msg ? [el("strong", {}, kind === "error" ? "error" : "working"), msg] : []));
}

// ---- rendering ----
function badgeFor(c) {
  const dot = el("i", { class: "dot" });
  if (c.state !== "running") return el("span", { class: "badge stopped" }, dot, c.state);
  if (c.ready === true) return el("span", { class: "badge ready" }, dot, "ready");
  if (c.ready === false) return el("span", { class: "badge starting" }, dot, "starting");
  return el("span", { class: "badge running" }, dot, "running");
}

async function run(label, fn) {
  if (working) return;
  working = true;
  say(label);
  render(lastStatus);
  try {
    await fn();
    say("");
  } catch (e) {
    if (e.message !== "auth") say(e.message, "error");
  } finally {
    working = false;
    await refresh();
  }
}

const TAIL = 150;

async function toggleLogs(name) {
  if (openLogs.has(name)) openLogs.delete(name);
  else openLogs.add(name);
  render(lastStatus);
  if (!openLogs.has(name)) return;
  logText.set(name, "loading...");
  render(lastStatus);
  try {
    logText.set(name, (await api(`/api/containers/${encodeURIComponent(name)}/logs?tail=${TAIL}`)).logs || "(no output)");
  } catch (e) {
    logText.set(name, e.message);
  }
  render(lastStatus);
  const pre = document.querySelector(`pre.logs[data-name="${CSS.escape(name)}"]`);
  if (pre) pre.scrollTop = pre.scrollHeight;
}

function render(s) {
  if (!s) return;
  const disabled = working || s.busy || readOnly;

  $("modes").replaceChildren(...s.modes.map((m) =>
    el("button", {
      type: "button",
      class: m.active ? "btn btn-primary active" : "btn",
      "aria-pressed": String(m.active),
      disabled,
      onclick: () => run(`switching to ${m.label}, waiting until ready...`, () => api(`/api/mode/${encodeURIComponent(m.id)}?wait=true`, "POST")),
    }, m.active ? m.label : `Switch to ${m.label}`)));

  $("containers").replaceChildren(...s.containers.map((c) => {
    const running = c.state === "running";
    const open = openLogs.has(c.name);
    const act = (verb) => () => run(`${verb} ${c.label}...`, () => api(`/api/containers/${encodeURIComponent(c.name)}/${verb}`, "POST"));
    const pre = el("pre", { class: "logs", "data-name": c.name, tabindex: "0", "aria-label": `${c.label} logs` });
    pre.textContent = logText.get(c.name) ?? "";
    return el("article", { class: "card", "aria-label": c.label },
      el("div", { class: "card-head" },
        el("h3", { class: "card-title" }, c.label,
          c.url ? el("a", { class: "host", href: c.url, target: "_blank", rel: "noopener noreferrer" }, c.url.replace(/^https?:\/\//, "")) : ""),
        badgeFor(c)),
      el("p", { class: "desc" }, c.description),
      el("div", { class: "actions" },
        el("button", { type: "button", class: "btn", disabled: disabled || running, onclick: act("start") }, "Start"),
        el("button", { type: "button", class: "btn btn-danger", disabled: disabled || !running, onclick: act("stop") }, "Stop"),
        el("button", { type: "button", class: "btn", disabled: disabled || !running, onclick: act("restart") }, "Restart"),
        el("button", { type: "button", class: "btn btn-ghost", "aria-expanded": String(open), onclick: () => toggleLogs(c.name) }, "Logs")),
      el("div", { class: "term", hidden: !open },
        el("div", { class: "term-bar" }, `${c.name} / logs`),
        el("div", { class: "term-body" },
          el("p", { class: "prompt" }, el("span", {}, "$"), ` docker logs --tail ${TAIL} ${c.name}`),
          pre)));
  }));

  const m = s.memory;
  const ramUsed = m.ramTotalBytes !== null && m.ramAvailableBytes !== null ? m.ramTotalBytes - m.ramAvailableBytes : null;
  $("memory").replaceChildren(...[
    meter("System RAM", ramUsed, m.ramTotalBytes),
    meter("GPU VRAM (reserved)", m.vramUsedBytes, m.vramTotalBytes),
    meter("GPU shared memory (GTT)", m.gttUsedBytes, m.gttTotalBytes),
  ].filter(Boolean));
}


async function probeModels() {
  if (await models.available() && !available.includes("models")) {
    available.splice(1, 0, "models");
    buildTabs();
  }
}

let probed = false;
async function refresh() {
  try {
    lastStatus = await api("/api/status");
    render(lastStatus);
    refreshHistory();
    if (!probed) {
      probed = true;
      await probeModels();
      const wanted = location.hash.slice(1);
      if (wanted && wanted !== tab && available.includes(wanted)) setTab(wanted);
    }
  } catch (e) {
    if (e.message !== "auth" && e.message !== "cancelled") say(`cannot reach the server: ${e.message}`, "error");
  }
}

let lastHistory = 0;
async function refreshHistory() {
  if (Date.now() - lastHistory < 30_000) return;
  lastHistory = Date.now();
  try {
    const h = await api("/api/history");
    renderHistory($("history"), h, Object.fromEntries((lastStatus?.modes ?? []).map((m) => [m.id, m.label])));
  } catch (e) {
    if (e.message !== "auth" && e.message !== "cancelled") $("history").replaceChildren(el("p", { class: "comment" }, "history not available"));
  }
}

function startPolling() {
  clearInterval(pollTimer);
  refresh();
  pollTimer = setInterval(() => { if (!document.hidden && tab === "services") refresh(); }, 3000);
}

// ---- boot: who is this, and which page is it ----
async function boot() {
  stopWork();
  mode = "anon";
  probed = false;
  lastStatus = null;
  say("");
  session = await loadSession();
  if (!session) { show(); toast("cannot reach the server", "error"); return; }

  const path = location.pathname;
  const invite = /^\/invite\/([A-Za-z0-9_-]{20,80})$/.exec(path);
  if (invite) {
    mode = "anon";
    $("tabs").hidden = true; $("who").hidden = true; $("logout").hidden = true;
    show("enroll");
    await auth.showEnroll($("enroll"), invite[1]);
    return;
  }

  let rejected = "";
  if (session.authenticated) {
    mode = "session";
    // a cookie session wins: an old shared token left in the browser would be sent as a bearer and override it
    legacyToken = "";
    localStorage.removeItem(LEGACY_KEY);
  } else if (legacyToken) {
    const status = await fetch("/api/status", { headers: { authorization: `Bearer ${legacyToken}` } }).then((r) => r.status).catch(() => 0);
    if (status === 401 || status === 403 || status === 429) { rejected = status === 429 ? "too many attempts, wait a minute." : "token rejected."; legacyToken = ""; localStorage.removeItem(LEGACY_KEY); }
    else if (status > 0) mode = "legacy"; // reachable (the services may still be unhappy: the dashboard says so)
  }
  if (mode === "anon") { await showLogin(rejected); return; }

  const role = mode === "legacy" ? "admin" : session.user.role;
  readOnly = role === "viewer";
  $("who").hidden = false;
  $("who").textContent = mode === "legacy" ? "shared token" : `${session.user.username} · ${role}`;
  $("logout").hidden = false;

  if (path === "/oauth/authorize" && mode === "session") {
    $("tabs").hidden = true;
    show("consent");
    await auth.showConsent($("consent"));
    return;
  }
  if (path !== "/") history.replaceState(null, "", "/" + location.hash);

  available = ["services"];
  if (mode === "session") available.push("account");
  if (role === "admin" && session.accounts !== false) available.push("users", "audit");
  tab = "services";
  buildTabs();
  show("dash");
  startPolling();
}

$("logout").addEventListener("click", async () => {
  if (mode === "session") await fetch("/auth/logout", { method: "POST" }).catch(() => {});
  localStorage.removeItem(LEGACY_KEY);
  legacyToken = "";
  openLogs.clear();
  logText.clear();
  session = null;
  history.replaceState(null, "", "/");
  await boot();
});

boot();
