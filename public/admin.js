import { confirmButton, el, field, fmtAgo, fmtTime, secretBox } from "/ui.js";

const ROLES = ["viewer", "operator", "admin"];

/** The Users tab (administrators). */
export function createUsers({ ctx }) {
  const root = document.getElementById("users");
  let shownLink = null;
  const say = (msg, kind = "ok") => ctx.toast(msg, kind);
  const act = (fn) => async () => { try { await fn(); } catch (e) { if (e.message !== "auth" && e.message !== "cancelled") say(e.message, "error"); } };

  async function load() {
    const data = await ctx.api("/api/users");
    const me = ctx.session().user ?? { id: null, role: "admin" }; // the shared token has no account
    const canManage = me.role === "admin";
    const blocks = [];
    if (shownLink) blocks.push(el("div", { class: "block" }, el("div", { class: "section-head" }, el("h2", {}, shownLink.title), el("p", { class: "comment" }, "send it to the person; it works once")),
      secretBox(shownLink.link), el("button", { type: "button", class: "btn", onclick: () => { shownLink = null; load(); } }, "Done")));

    blocks.push(el("div", { class: "block" }, el("div", { class: "section-head" }, el("h2", {}, "People"), el("p", { class: "comment" }, data.legacyTokenEnabled ? "the shared token still works: it stops after the first admin enrolls" : "the shared token is off")),
      el("div", { class: "table-wrap" }, el("table", { class: "table" },
        el("thead", {}, el("tr", {}, ...["user", "role", "sign-in", "last seen", ""].map((h) => el("th", { scope: "col" }, h)))),
        el("tbody", {}, ...data.users.map((u) => {
          const self = u.id === me.id;
          const role = el("select", { "aria-label": `role of ${u.username}`, disabled: !canManage || self }, ...ROLES.map((r) => el("option", { value: r, selected: r === u.role }, r)));
          role.addEventListener("change", act(async () => { await ctx.api(`/api/users/${u.id}`, "PUT", { role: role.value }); say(`${u.username} is now ${role.value}`); await load(); }));
          const actions = canManage && !self ? el("div", { class: "actions" },
            el("button", { type: "button", class: "btn", onclick: act(async () => { await ctx.api(`/api/users/${u.id}`, "PUT", { disabled: !u.disabled }); await load(); }) }, u.disabled ? "Enable" : "Disable"),
            confirmButton({ label: "Reset", confirmLabel: "Wipe sign-in?", className: "btn", onConfirm: act(async () => { const r = await ctx.api(`/api/users/${u.id}/reset`, "POST"); shownLink = { title: `Reset link for ${u.username}`, link: r.link }; await load(); }) }),
            confirmButton({ label: "Delete", confirmLabel: "Really delete?", onConfirm: act(async () => { await ctx.api(`/api/users/${u.id}`, "DELETE"); await load(); }) })) : "";
          return el("tr", {}, el("td", {}, el("strong", {}, u.username), self ? " (you)" : "", u.disabled ? el("span", { class: "badge stopped" }, "disabled") : ""), el("td", {}, role),
            el("td", {}, [u.passkeys > 0 ? `${u.passkeys} passkey${u.passkeys > 1 ? "s" : ""}` : "", u.hasPassword && u.hasTotp ? "password + code" : ""].filter(Boolean).join(", ") || "none"), el("td", {}, fmtAgo(u.lastLoginAt)), el("td", {}, actions));
        }))))));

    if (canManage) {
      const name = field("username", { type: "text", required: true, minlength: 2, maxlength: 64, autocomplete: "off" });
      const role = field("role", { tag: "select", attrs: {} });
      role.input.append(...ROLES.map((r) => el("option", { value: r, selected: r === "viewer" }, r)));
      const go = el("button", { type: "submit", class: "btn btn-primary" }, "Create invite link");
      const form = el("form", { class: "stack", id: "invite-form" }, name.row, role.row, go);
      form.addEventListener("submit", (e) => { e.preventDefault(); act(async () => {
        const r = await ctx.api("/api/users/invite", "POST", { username: name.input.value.trim(), role: role.input.value });
        shownLink = { title: `Invite for ${r.username}`, link: r.link };
        await load();
      })(); });
      blocks.push(el("div", { class: "block" }, el("div", { class: "section-head" }, el("h2", {}, "Invite"), el("p", { class: "comment" }, "a link, valid 24 hours, single use")), form,
        ...data.invites.map((i) => el("div", { class: "list-row" }, el("span", {}, el("strong", {}, i.username ?? "first admin"), ` · ${i.role} · ${i.purpose} · by ${i.createdBy} · expires ${fmtTime(i.expiresAt)}`),
          confirmButton({ label: "Cancel invite", confirmLabel: "Really?", onConfirm: act(async () => { await ctx.api(`/api/users/invites/${i.id}`, "DELETE"); await load(); }) })))));
    }
    if (canManage) {
      blocks.push(el("div", { class: "block" }, el("div", { class: "section-head" }, el("h2", {}, "Backup"), el("p", { class: "comment" }, "accounts database, master key and presets in one file")),
        el("p", { class: "comment" }, "The file holds the master key, so keep it as private as the key itself. Restore needs all of it together."),
        el("button", { type: "button", class: "btn", id: "backup-download", onclick: act(async () => { say(`downloaded ${await ctx.download("/api/backup")}`); }) }, "Download backup")));
    }
    root.replaceChildren(...blocks);
  }
  return { show: load, hide() { shownLink = null; } };
}

/** The Audit tab. */
export function createAudit({ ctx }) {
  const root = document.getElementById("audit");
  const filters = { actor: "", action: "", outcome: "" };
  let events = [];
  let head = null;
  let more = true;
  let verifyResult = null;
  const say = (msg, kind = "ok") => ctx.toast(msg, kind);
  const query = (extra = {}) => new URLSearchParams(Object.entries({ ...filters, ...extra }).filter(([, v]) => v)).toString();

  async function fetchPage(reset) {
    const before = reset || events.length === 0 ? undefined : events[events.length - 1].id;
    const r = await ctx.api(`/api/audit?${query({ limit: 50, ...(before ? { before } : {}) })}`);
    events = reset ? r.events : events.concat(r.events);
    more = r.events.length === 50;
    head = r.head;
  }

  async function load(reset = true) {
    await fetchPage(reset);
    render();
  }

  function render() {
    const actor = field("actor", { type: "text", value: filters.actor, maxlength: 64 });
    const action = field("action", { type: "text", value: filters.action, maxlength: 64, placeholder: "e.g. auth.login_failed" });
    const outcome = field("outcome", { tag: "select", attrs: {} });
    outcome.input.append(...["", "allowed", "denied", "error"].map((o) => el("option", { value: o, selected: o === filters.outcome }, o || "any")));
    const apply = el("button", { type: "submit", class: "btn" }, "Filter");
    const form = el("form", { class: "row filter", id: "audit-filter" }, actor.row, action.row, outcome.row, apply);
    form.addEventListener("submit", (e) => { e.preventDefault(); filters.actor = actor.input.value.trim(); filters.action = action.input.value.trim(); filters.outcome = outcome.input.value; load(true).catch((er) => say(er.message, "error")); });

    const verify = el("button", { type: "button", id: "audit-verify", class: "btn", onclick: async () => {
      try { verifyResult = await ctx.api("/api/audit/verify"); render(); } catch (e) { say(e.message, "error"); }
    } }, "Verify the chain");
    const status = verifyResult ? (verifyResult.ok ? el("span", { class: "badge ready", id: "audit-verify-result" }, el("i", { class: "dot" }), `intact · ${verifyResult.count} events`) : el("span", { class: "badge stopped", id: "audit-verify-result" }, el("i", { class: "dot" }), `broken at event ${verifyResult.problem?.id ?? "?"}`)) : "";
    const head_ = head ? el("p", { class: "note" }, "Latest hash: ", el("code", {}, String(head.hash ?? head).slice(0, 16)), " — write it down to detect later rewrites.") : "";

    const rows = events.map((e) => el("tr", { class: e.outcome === "denied" || e.outcome === "error" ? "bad" : "" },
      el("td", {}, new Date(e.ts).toLocaleString()), el("td", {}, `${e.actor.name ?? e.actor.kind}`), el("td", {}, e.action), el("td", {}, e.target ?? ""), el("td", {}, el("span", { class: `badge ${e.outcome === "allowed" ? "ready" : "stopped"}` }, e.outcome)), el("td", {}, e.ip ?? "")));
    root.replaceChildren(el("div", { class: "block" },
      el("div", { class: "section-head" }, el("h2", {}, "Audit log"), el("p", { class: "comment" }, "append-only and hash-chained")),
      form, el("div", { class: "row" }, verify, status,
        el("a", { class: "btn", href: `/api/audit/export?${query({ format: "csv" })}`, download: "" }, "Export CSV"), el("a", { class: "btn", href: `/api/audit/export?${query({ format: "json" })}`, download: "" }, "Export JSON")), head_,
      el("div", { class: "table-wrap" }, el("table", { class: "table", id: "audit-table" }, el("thead", {}, el("tr", {}, ...["time", "who", "action", "target", "outcome", "from"].map((h) => el("th", { scope: "col" }, h)))), el("tbody", {}, ...rows))),
      events.length === 0 ? el("p", { class: "note" }, "No events match.") : "",
      more && events.length ? el("button", { type: "button", class: "btn", onclick: () => load(false).catch((er) => say(er.message, "error")) }, "Load older events") : ""));
  }
  return { show: () => load(true), hide() {} };
}
