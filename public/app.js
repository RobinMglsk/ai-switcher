const TOKEN_KEY = "ai-switch-token";
const $ = (id) => document.getElementById(id);

let token = localStorage.getItem(TOKEN_KEY) || "";
let pollTimer = null;
let working = false; // a switch/action request is in flight
const openLogs = new Map(); // container name -> pre element text cache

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

async function api(path, method = "GET") {
  const res = await fetch(path, { method, headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401 || res.status === 429) {
    showLogin(res.status === 429 ? "Too many attempts, wait a minute." : "Token rejected.");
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

const say = (msg) => { $("message").textContent = msg; };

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
    el("div", { class: cls }, fill));
}

function pillFor(c) {
  if (c.state !== "running") return el("span", { class: "pill stopped" }, c.state);
  if (c.ready === true) return el("span", { class: "pill ready" }, "ready");
  if (c.ready === false) return el("span", { class: "pill starting" }, "starting");
  return el("span", { class: "pill running" }, "running");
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
    if (e.message !== "auth") say(e.message);
  } finally {
    working = false;
    await refresh();
  }
}

async function toggleLogs(name, pre) {
  if (!pre.hidden) { pre.hidden = true; openLogs.delete(name); return; }
  pre.hidden = false;
  openLogs.set(name, true);
  pre.textContent = "loading...";
  try {
    pre.textContent = (await api(`/api/containers/${encodeURIComponent(name)}/logs?tail=150`)).logs || "(no output)";
    pre.scrollTop = pre.scrollHeight;
  } catch (e) {
    pre.textContent = e.message;
  }
}

let lastStatus = null;

function render(s) {
  if (!s) return;
  const disabled = working || s.busy;

  $("modes").replaceChildren(...s.modes.map((m) =>
    el("button", {
      class: m.active ? "active primary" : "",
      disabled,
      onclick: () => run(`Switching to ${m.label}, waiting until ready...`, () => api(`/api/mode/${encodeURIComponent(m.id)}?wait=true`, "POST")),
    }, m.active ? m.label : `Switch to ${m.label}`)));

  // keep open log panels open across re-renders
  const prev = new Map([...$("containers").querySelectorAll("pre.logs")].map((p) => [p.dataset.name, p]));
  $("containers").replaceChildren(...s.containers.map((c) => {
    const running = c.state === "running";
    const pre = el("pre", { class: "logs", "data-name": c.name, hidden: !openLogs.has(c.name) });
    pre.textContent = prev.get(c.name)?.textContent ?? "";
    const act = (verb) => () => run(`${verb} ${c.label}...`, () => api(`/api/containers/${encodeURIComponent(c.name)}/${verb}`, "POST"));
    return el("div", { class: "card" },
      el("div", { class: "card-head" },
        el("span", { class: "card-title" }, c.label,
          c.url ? el("a", { href: c.url, target: "_blank", rel: "noopener noreferrer" }, c.url.replace(/^https?:\/\//, "")) : ""),
        pillFor(c)),
      el("div", { class: "desc" }, c.description),
      el("div", { class: "actions" },
        el("button", { disabled: disabled || running, onclick: act("start") }, "Start"),
        el("button", { class: "danger", disabled: disabled || !running, onclick: act("stop") }, "Stop"),
        el("button", { disabled: disabled || !running, onclick: act("restart") }, "Restart"),
        el("button", { class: "ghost", onclick: () => toggleLogs(c.name, pre) }, "Logs")),
      pre);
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
    if (e.message !== "auth") say(`Cannot reach server: ${e.message}`);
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
  showLogin();
});

if (token) startPolling(); else showLogin();
