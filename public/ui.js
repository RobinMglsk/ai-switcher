import { qrSvg } from "/qr.js";
// Small DOM helpers shared by app.js and models.js. Everything is built with createElement/textContent, never innerHTML.
export const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

export function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") node.className = v;
    else if (k === "value") node.value = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) node.append(c);
  return node;
}

export const fmtBytes = (b) => (b >= GIB ? `${(b / GIB).toFixed(1)} GiB` : `${Math.max(0, b / MIB).toFixed(b >= 10 * MIB ? 0 : 1)} MiB`);
export const fmtGiB = (b) => `${(b / GIB).toFixed(1)} GiB`;

export function fmtDuration(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "";
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function meter(label, used, total, text) {
  if (total === null || used === null) return null;
  const pct = total ? Math.min(100, (used / total) * 100) : 0;
  const cls = pct >= 90 ? "bar full" : pct >= 70 ? "bar high" : "bar";
  const fill = el("span");
  fill.style.width = `${pct.toFixed(1)}%`;
  return el("div", { class: "meter" },
    el("div", { class: "meter-label" }, el("span", {}, label), el("span", {}, text ?? `${fmtGiB(used)} / ${fmtGiB(total)}`)),
    el("div", { class: cls, role: "img", "aria-label": `${label}: ${pct.toFixed(0)} percent used` }, fill));
}

/** A button that needs a second click within 4 seconds, so a stray click never deletes anything. */
export function confirmButton({ label, confirmLabel = "Confirm", className = "btn btn-danger", onConfirm, disabled = false }) {
  let timer = null;
  const btn = el("button", { type: "button", class: className, disabled }, label);
  btn.addEventListener("click", () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
      btn.textContent = label;
      btn.classList.remove("armed");
      onConfirm();
      return;
    }
    btn.textContent = confirmLabel;
    btn.classList.add("armed");
    timer = setTimeout(() => {
      timer = null;
      btn.textContent = label;
      btn.classList.remove("armed");
    }, 4000);
  });
  return btn;
}

export const fmtTime = (ms) => (ms ? new Date(ms).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never");

export function fmtAgo(ms) {
  if (!ms) return "never";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

/** A labelled input row. Returns { row, input }. */
export function field(label, props = {}) {
  const id = props.id ?? `f-${Math.random().toString(36).slice(2, 9)}`;
  const input = props.tag === "select" ? el("select", { id, ...props.attrs }) : el("input", { id, ...props });
  return { row: el("div", { class: "field" }, el("label", { class: "label", for: id }, label), input), input };
}

/** Shows a secret exactly once, with a copy button. */
export function secretBox(text, { label = "copy" } = {}) {
  const copy = el("button", { type: "button", class: "btn", onclick: async () => {
    try { await navigator.clipboard.writeText(text); copy.textContent = "copied"; } catch { copy.textContent = "select and copy"; }
  } }, label);
  const pre = el("pre", { class: "secret", tabindex: "0" });
  pre.textContent = text;
  return el("div", { class: "secret-box" }, pre, copy);
}

/** The authenticator setup link as a QR code (drawn locally, nothing leaves the page); empty if it cannot be encoded. */
export function qrBox(text) {
  try {
    return el("div", { class: "qr-box" }, qrSvg(text, { scale: 5, label: "QR code with the authenticator setup key" }), el("p", { class: "note" }, "Scan with an authenticator app, or copy the key."));
  } catch { return null; }
}

/** Shows a message as a toast; `ok` or `error`. */
export const makeSay = (ctx) => (msg, kind = "ok") => ctx.toast(msg, kind);

/** Wraps an action so a failure becomes an error toast; sign-in prompts and cancelled dialogs stay quiet. */
export const makeAct = (say) => (fn) => async () => { try { await fn(); } catch (e) { if (e.message !== "auth" && e.message !== "cancelled") say(e.message, "error"); } };
