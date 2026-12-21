import { el, fmtGiB } from "/ui.js";

const NS = "http://www.w3.org/2000/svg";
const svg = (tag, attrs = {}, ...kids) => {
  const n = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  n.append(...kids);
  return n;
};

const W = 720, H = 200, L = 44, R = 8, T = 8, B = 22;
const SERIES = [
  { key: "ramUsed", total: "ramTotal", label: "System RAM", cls: "ser-ram" },
  { key: "vramUsed", total: "vramTotal", label: "GPU VRAM", cls: "ser-vram" },
  { key: "gttUsed", total: "gttTotal", label: "GPU shared (GTT)", cls: "ser-gtt" },
];
const hhmm = (ms) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Line chart of memory use over the window, with a marker + label at every mode change. Values are plain text in the legend/table for screen readers. */
export function renderHistory(box, h, modeLabels = {}) {
  const label = (id) => (id === null ? "no mode" : (modeLabels[id] ?? id));
  if (!h || h.samples.length < 2) {
    box.replaceChildren(el("p", { class: "comment" }, "collecting samples: the chart fills in as the service runs (one point a minute)."));
    return;
  }
  const end = h.samples[h.samples.length - 1].t;
  const start = end - h.windowMs;
  const x = (t) => L + ((t - start) / h.windowMs) * (W - L - R);
  const max = Math.max(1, ...SERIES.map((s) => h[s.total] ?? 0), ...h.samples.flatMap((s) => SERIES.map((q) => s[q.key] ?? 0)));
  const y = (v) => T + (1 - v / max) * (H - T - B);

  const g = svg("svg", { viewBox: `0 0 ${W} ${H}`, class: "hist-svg", role: "img", "aria-label": `Memory use over the last ${Math.round(h.windowMs / 3600000)} hours, ${h.changes.length} mode changes` });
  for (let i = 0; i <= 4; i++) {
    const v = (max * i) / 4;
    g.append(svg("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: "hist-grid" }), svg("text", { x: L - 6, y: y(v) + 3, class: "hist-tick", "text-anchor": "end" }, `${Math.round(v / 1024 ** 3)}`));
  }
  for (let i = 0; i <= 4; i++) {
    const t = start + (h.windowMs * i) / 4;
    g.append(svg("text", { x: x(t), y: H - 6, class: "hist-tick", "text-anchor": i === 0 ? "start" : i === 4 ? "end" : "middle" }, hhmm(t)));
  }
  for (const s of SERIES) {
    // break the line where samples are missing (service restart, docker down)
    let d = "", prev = null;
    for (const p of h.samples) {
      if (p[s.key] === null) { prev = null; continue; }
      d += `${prev !== null && p.t - prev <= h.intervalMs * 2.5 ? "L" : "M"}${x(p.t).toFixed(1)},${y(p[s.key]).toFixed(1)}`;
      prev = p.t;
    }
    if (d) g.append(svg("path", { d, class: `hist-line ${s.cls}` }));
  }
  h.changes.forEach((c, i) => {
    g.append(
      svg("line", { x1: x(c.t), x2: x(c.t), y1: T, y2: H - B, class: "hist-mode" }),
      svg("text", { x: x(c.t) + 3, y: T + 9 + (i % 2) * 11, class: "hist-modelabel", "text-anchor": x(c.t) > W - 110 ? "end" : "start", dx: x(c.t) > W - 110 ? -6 : 0 }, label(c.to)));
  });

  const last = h.samples[h.samples.length - 1];
  const legend = el("ul", { class: "hist-legend" }, ...SERIES.filter((s) => last[s.key] !== null).map((s) =>
    el("li", {}, el("span", { class: `hist-swatch ${s.cls}`, "aria-hidden": "true" }), `${s.label} ${fmtGiB(last[s.key])}`)));
  const changes = h.changes.length
    ? el("p", { class: "comment" }, `mode changes: ${h.changes.slice(-5).map((c) => `${hhmm(c.t)} ${label(c.from)} → ${label(c.to)}`).join(", ")}`)
    : el("p", { class: "comment" }, `no mode changes in this window (now ${label(last.mode)})`);
  box.replaceChildren(g, legend, changes, el("p", { class: "comment" }, "axis in GiB"));
}
