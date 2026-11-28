import { el, meter } from "/ui.js";
import { createModels } from "/models.js";

const TOKEN_KEY = "ai-switch-token";
const $ = (id) => document.getElementById(id);
const root = document.documentElement;

let token = localStorage.getItem(TOKEN_KEY) || "";
let pollTimer = null;
let working = false; // a switch/action request is in flight
let lastStatus = null;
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

// ---- api ----
async function api(path, method = "GET", body) {
  const headers = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  if (res.status === 401 || res.status === 429) {
    showLogin(res.status === 429 ? "too many attempts, wait a minute." : "token rejected.");
    throw new Error("auth");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showLogin(error = "") {
  clearInterval(pollTimer);
  models.reset();
  modelsAvailable = false;
  $("tabs").hidden = true;
  $("models").hidden = true;
  $("login").hidden = false;
  $("dash").hidden = true;
  $("logout").hidden = true;
  $("login-error").textContent = error;
}

function showDash() {
  $("login").hidden = true;
  $("dash").hidden = tab === "models";
  $("logout").hidden = false;
}

function say(msg, kind = "warn") {
  const box = $("message");
  box.hidden = !msg;
  box.dataset.kind = kind;
  box.replaceChildren(...(msg ? [el("strong", {}, kind === "error" ? "error" : "working"), msg] : []));
}

// ---- rendering ----
const models = createModels({ api });
let modelsAvailable = false;
let tab = "services";

function setTab(next) {
  tab = next === "models" && modelsAvailable ? "models" : "services";
  const onModels = tab === "models";
  $("dash").hidden = onModels;
  $("models").hidden = !onModels;
  for (const [id, name] of [["tab-services", "services"], ["tab-models", "models"]]) {
    const btn = $(id);
    btn.setAttribute("aria-selected", String(tab === name));
    btn.tabIndex = tab === name ? 0 : -1;
  }
  if (location.hash !== (onModels ? "#models" : "") && (onModels || location.hash === "#models")) history.replaceState(null, "", onModels ? "#models" : location.pathname);
  if (onModels) models.show().catch((e) => { if (e.message !== "auth") say(e.message, "error"); });
  else models.hide();
}
$("tab-services").addEventListener("click", () => setTab("services"));
$("tab-models").addEventListener("click", () => setTab("models"));
$("tabs").addEventListener("keydown", (e) => {
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
  const order = modelsAvailable ? ["services", "models"] : ["services"];
  const next = order[(order.indexOf(tab) + (e.key === "ArrowRight" ? 1 : order.length - 1)) % order.length];
  setTab(next);
  $(next === "models" ? "tab-models" : "tab-services").focus();
});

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
  const disabled = working || s.busy;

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
  modelsAvailable = await models.available();
  $("tabs").hidden = !modelsAvailable;
  $("tab-models").hidden = !modelsAvailable;
  if (modelsAvailable && location.hash === "#models") setTab("models");
}

let probed = false;
async function refresh() {
  try {
    lastStatus = await api("/api/status");
    showDash();
    render(lastStatus);
    if (!probed) {
      probed = true;
      await probeModels();
    }
  } catch (e) {
    if (e.message !== "auth") {
      say(`cannot reach the server: ${e.message}`, "error");
    }
  }
}

function startPolling() {
  clearInterval(pollTimer);
  refresh();
  pollTimer = setInterval(() => { if (!document.hidden) refresh(); }, 3000);
}

$("login-form").addEventListener("submit", (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  localStorage.setItem(TOKEN_KEY, token);
  $("token").value = "";
  startPolling();
});

$("logout").addEventListener("click", () => {
  localStorage.removeItem(TOKEN_KEY);
  token = "";
  lastStatus = null;
  openLogs.clear();
  logText.clear();
  probed = false;
  tab = "services";
  say("");
  showLogin();
});

if (token) startPolling(); else showLogin();
