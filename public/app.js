const TOKEN_KEY = "ai-switch-token";
const $ = (id) => document.getElementById(id);
const root = document.documentElement;

let token = localStorage.getItem(TOKEN_KEY) || "";
let pollTimer = null;
let working = false; // a switch/action request is in flight
let lastStatus = null;
const openLogs = new Set(); // container names whose log panel is open
const logText = new Map(); // container name -> last fetched log text

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) node.append(c);
  return node;
}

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
async function api(path, method = "GET") {
  const res = await fetch(path, { method, headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 429) {
    showLogin(res.status === 429 ? "too many attempts, wait a minute." : "token rejected.");
    throw new Error("auth");
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function showLogin(error = "") {
  clearInterval(pollTimer);
  $("login").hidden = false;
  $("dash").hidden = true;
  $("logout").hidden = true;
  $("login-error").textContent = error;
}

function showDash() {
  $("login").hidden = true;
  $("dash").hidden = false;
  $("logout").hidden = false;
}

function say(msg, kind = "warn") {
  const box = $("message");
  box.hidden = !msg;
  box.dataset.kind = kind;
  box.replaceChildren(...(msg ? [el("strong", {}, kind === "error" ? "error" : "working"), msg] : []));
}

// ---- rendering ----
const GIB = 1024 ** 3;
const fmt = (b) => `${(b / GIB).toFixed(1)} GiB`;

function meter(label, used, total) {
  if (total === null || used === null) return null;
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  const cls = pct >= 90 ? "bar full" : pct >= 70 ? "bar high" : "bar";
  const fill = el("span");
  fill.style.width = `${pct.toFixed(1)}%`;
  return el("div", { class: "meter" },
    el("div", { class: "meter-label" }, el("span", {}, label), el("span", {}, `${fmt(used)} / ${fmt(total)}`)),
    el("div", { class: cls, role: "img", "aria-label": `${label}: ${pct.toFixed(0)} percent used` }, fill));
}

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

async function refresh() {
  try {
    lastStatus = await api("/api/status");
    showDash();
    render(lastStatus);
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
  say("");
  showLogin();
});

if (token) startPolling(); else showLogin();
