import { confirmButton, el, fmtBytes, fmtDuration, fmtGiB, meter } from "/ui.js";

const PRESET_KEY_ORDER = ["model", "mmproj", "c", "n-gpu-layers", "flash-attn", "jinja", "load-mode", "load-on-startup"];
const PATH_KEYS = new Set(["model", "mmproj", "model-draft"]);
let uid = 0;
const nextId = (p) => `${p}-${++uid}`;

/**
 * The Models tab: storage, downloads, installed files and llama.cpp presets.
 * `api(path, method, body)` comes from app.js (adds the token, throws on errors).
 */
export function createModels({ api }) {
  const root = document.getElementById("models");
  const $ = (id) => document.getElementById(id);
  let overview = null;
  let presets = null;
  let presetsError = "";
  let bench = { results: {}, job: null };
  let loaded = null;
  let benchTimer = null;
  let pollTimer = null;
  let visible = false;
  let busy = false;
  let lastActive = new Set();
  let fits = {};
  const openInfo = new Set();

  // ---- messages ----
  function say(msg, kind = "warn") {
    const box = $("models-message");
    box.hidden = !msg;
    box.dataset.kind = kind;
    box.replaceChildren(...(msg ? [el("strong", {}, kind === "error" ? "error" : kind === "ok" ? "done" : "working"), msg] : []));
  }

  async function act(label, fn) {
    if (busy) return;
    busy = true;
    say(label);
    try {
      const done = await fn();
      say(done ?? "", done ? "ok" : "warn");
    } catch (e) {
      if (e.message !== "auth") say(e.message, "error");
    } finally {
      busy = false;
    }
  }

  // ---- data ----
  async function refreshAll() {
    overview = await api("/api/models");
    presetsError = "";
    presets = null;
    if (overview.presets.enabled) {
      try {
        presets = await api("/api/models/presets");
        bench = await api("/api/models/bench");
        loaded = await api("/api/models/loaded").catch(() => null);
        fits = {};
        await Promise.all(presets.presets.map(async (p) => {
          fits[p.name] = await api(`/api/models/presets/${encodeURIComponent(p.name)}/fit`).catch(() => null);
        }));
        watchBench();
      } catch (e) {
        if (e.message === "auth") throw e;
        presetsError = e.message;
      }
    }
    render();
  }

  async function pollDownloads() {
    clearTimeout(pollTimer);
    if (!visible) return;
    let active = 0;
    try {
      const { downloads } = await api("/api/models/downloads");
      if (overview) overview.downloads = downloads;
      const nowActive = new Set(downloads.filter((d) => d.status === "queued" || d.status === "downloading").map((d) => d.id));
      active = nowActive.size;
      const finished = [...lastActive].some((id) => !nowActive.has(id));
      lastActive = nowActive;
      if (finished) await refreshAll(); // new file on disk: reload everything
      else renderDownloads();
    } catch (e) {
      if (e.message === "auth") return;
    }
    pollTimer = setTimeout(pollDownloads, active ? 1000 : 4000);
  }

  // ---- storage ----
  function renderStorage() {
    $("storage").replaceChildren(...overview.stores.map((s) => meter(`${s.label} disk`, s.totalBytes - s.freeBytes, s.totalBytes, `${fmtGiB(s.freeBytes)} free of ${fmtGiB(s.totalBytes)}`)).filter(Boolean));
  }

  // ---- download form ----
  function renderForm() {
    const form = $("dl-form");
    const keep = {
      store: form.querySelector("select[name=store]")?.value,
      repo: form.querySelector("input[name=repo]")?.value ?? "",
      file: form.querySelector("input[name=file]")?.value ?? "",
      folder: form.querySelector("[name=folder]")?.value ?? "",
    };
    const storeSel = el("select", { name: "store", id: "dl-store" }, ...overview.stores.map((s) => el("option", { value: s.id }, s.label)));
    if (keep.store && overview.stores.some((s) => s.id === keep.store)) storeSel.value = keep.store;
    const folderWrap = el("div", { class: "field" });
    const buildFolder = () => {
      const st = overview.stores.find((s) => s.id === storeSel.value);
      const prev = folderWrap.querySelector("[name=folder]")?.value ?? keep.folder;
      const control = st.folders
        ? el("select", { name: "folder", id: "dl-folder" }, ...st.folders.map((f) => el("option", { value: f }, f)))
        : el("input", { name: "folder", id: "dl-folder", type: "text", placeholder: "repo name", autocomplete: "off", maxlength: "100" });
      if (prev) control.value = prev;
      folderWrap.replaceChildren(el("label", { class: "label", for: "dl-folder" }, st.folders ? "model type" : "folder"), control);
    };
    storeSel.addEventListener("change", () => { folderWrap.querySelector("[name=folder]")?.remove(); keep.folder = ""; buildFolder(); });
    buildFolder();
    const repo = el("input", { name: "repo", id: "dl-repo", type: "text", required: true, placeholder: "unsloth/Qwen-Image-Edit-2511-GGUF", autocomplete: "off", spellcheck: "false", maxlength: "190", value: keep.repo });
    const file = el("input", { name: "file", id: "dl-file", type: "text", required: true, placeholder: "qwen-image-edit-2511-Q6_K.gguf", autocomplete: "off", spellcheck: "false", maxlength: "500", value: keep.file });
    form.replaceChildren(
      el("div", { class: "field" }, el("label", { class: "label", for: "dl-store" }, "store"), storeSel),
      folderWrap,
      el("div", { class: "field wide" }, el("label", { class: "label", for: "dl-repo" }, "huggingface repo"), repo),
      el("div", { class: "field wide" }, el("label", { class: "label", for: "dl-file" }, "file in the repo"), file),
      el("div", { class: "field" }, el("button", { type: "submit", class: "btn btn-primary" }, "Download")),
    );
    $("token-note").hidden = overview.hasToken;
  }

  $("dl-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const f = new FormData(e.target);
    const body = { store: f.get("store"), repo: String(f.get("repo")).trim(), file: String(f.get("file")).trim() };
    const folder = String(f.get("folder") ?? "").trim();
    if (folder) body.folder = folder;
    act("starting download...", async () => {
      await api("/api/models/downloads", "POST", body);
      e.target.querySelector("[name=repo]").value = "";
      e.target.querySelector("[name=file]").value = "";
      await pollDownloads();
      return "";
    });
  });

  // ---- downloads ----
  function downloadCard(d) {
    const live = d.status === "queued" || d.status === "downloading";
    const pct = d.totalBytes ? Math.min(100, (d.bytes / d.totalBytes) * 100) : 0;
    const fill = el("span");
    fill.style.width = `${pct.toFixed(1)}%`;
    const detail = live
      ? d.status === "queued"
        ? "waiting for the running download to finish"
        : [`${fmtBytes(d.bytes)}${d.totalBytes ? ` / ${fmtBytes(d.totalBytes)}` : ""}`, d.speedBps ? `${fmtBytes(d.speedBps)}/s` : "", d.etaSeconds ? `${fmtDuration(d.etaSeconds)} left` : ""].filter(Boolean).join(" · ")
      : d.status === "done"
        ? `${fmtBytes(d.bytes)} · ${d.verified ? "sha256 verified" : "no checksum published"}`
        : d.status === "cancelled" ? "cancelled, the partial file is kept for resuming" : "";
    const badgeClass = d.status === "done" ? "ready" : d.status === "error" ? "failed" : live ? "starting" : "stopped";
    return el("article", { class: "card dl", "aria-label": `download ${d.file}` },
      el("div", { class: "card-head" },
        el("h3", { class: "card-title ident" }, d.file.split("/").pop(), el("span", { class: "host" }, `${d.repo} → ${d.store}/${d.path}`)),
        el("span", { class: `badge ${badgeClass}` }, el("i", { class: "dot" }), d.status)),
      live || d.status === "done" ? el("div", { class: "bar progress", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(Math.round(pct)), "aria-label": `${d.file} progress` }, fill) : null,
      el("p", { class: "desc" }, detail),
      d.error ? el("p", { class: "error", role: "alert" }, d.error) : null,
      el("div", { class: "actions" },
        live ? el("button", { type: "button", class: "btn btn-danger", onclick: () => act("cancelling...", async () => { await api(`/api/models/downloads/${d.id}`, "DELETE"); await pollDownloads(); return ""; }) }, "Cancel") : null,
        live ? el("button", { type: "button", class: "btn btn-ghost", onclick: () => act("cancelling...", async () => { await api(`/api/models/downloads/${d.id}?discard=true`, "DELETE"); await pollDownloads(); await refreshAll(); return ""; }) }, "Cancel and discard") : null,
        !live ? el("button", { type: "button", class: "btn btn-ghost", onclick: () => act("", async () => { await api(`/api/models/downloads/${d.id}`, "DELETE"); await pollDownloads(); return ""; }) }, "Dismiss") : null));
  }

  function renderDownloads() {
    const list = overview?.downloads ?? [];
    $("downloads").replaceChildren(...list.map(downloadCard));
  }

  // ---- GGUF info and memory fit ----
  const FIT_BADGE = { fits: ["ready", "fits in memory"], "fits-when-free": ["starting", "fits if memory is freed"], "too-big": ["failed", "does not fit"] };
  const fmtParams = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)} B` : `${(n / 1e6).toFixed(0)} M`);

  function fitBadge(fit) {
    const [kind, text] = FIT_BADGE[fit.verdict];
    return el("span", { class: `badge ${kind}`, title: fit.summary }, el("i", { class: "dot" }), text);
  }

  /** Header facts and the memory estimate of one model file */
  function infoPanel(data, reload) {
    const { info, fit } = data;
    const row = (k, v) => (v === null || v === undefined || v === "" ? null : el("div", { class: "info-row" }, el("dt", {}, k), el("dd", {}, v)));
    const ctx = el("input", { type: "text", inputmode: "numeric", value: String(fit.ctx ?? ""), "aria-label": "context tokens for the estimate", maxlength: "9", size: "8", autocomplete: "off" });
    const again = el("button", { type: "button", class: "btn btn-ghost", onclick: () => reload(Number(ctx.value) > 0 ? Number(ctx.value) : null) }, "Recalculate");
    return el("div", { class: "info-panel", "aria-label": `info ${data.path}` },
      el("div", { class: "bench-line" }, fitBadge(fit), el("span", {}, fit.summary)),
      el("dl", { class: "info-grid" },
        row("architecture", info.architecture),
        row("name", info.name),
        row("parameters", info.parameters ? fmtParams(info.parameters) : null),
        row("quantisation", info.quant),
        row("trained context", info.contextLength ? `${info.contextLength.toLocaleString()} tokens` : null),
        row("layers", info.layers),
        row("experts", info.experts ? `${info.experts} (${info.expertsUsed ?? "?"} used per token)` : null),
        row("weights", fmtBytes(fit.weightBytes)),
        row(`KV cache${fit.ctx ? ` at ${fit.ctx.toLocaleString()} tokens` : ""}`, fit.ctx ? fmtBytes(fit.kvCacheBytes) : null),
        row("overhead", fmtBytes(fit.overheadBytes)),
        row("needed", fmtBytes(fit.neededBytes)),
        row("GPU memory free now", fit.freeBytes === null ? null : fmtBytes(fit.freeBytes)),
        row("GPU memory in total", fit.capacityBytes === null ? null : fmtBytes(fit.capacityBytes)),
        row("split model", info.parts ? `${info.parts.found} of ${info.parts.expected} parts on disk` : null)),
      info.auxiliary ? el("p", { class: "desc" }, "This looks like a projector or helper file, not a language model: the estimate covers its weights only.") : null,
      el("div", { class: "kv add" }, el("label", { class: "label" }, "context for the estimate"), ctx, again),
      el("p", { class: "desc" }, "An estimate: the KV cache assumes f16, real use also depends on batch size and the llama.cpp version."));
  }

  // ---- installed ----
  const infoId = (store, path) => `info-${store}-${path.replace(/[^A-Za-z0-9]/g, "_")}`;

  async function loadInfo(store, path, ctx) {
    const cell = $(infoId(store, path));
    if (!cell) return;
    try {
      const data = await api(`/api/models/info?store=${encodeURIComponent(store)}&path=${encodeURIComponent(path)}${ctx ? `&ctx=${ctx}` : ""}`);
      cell.replaceChildren(infoPanel(data, (c) => loadInfo(store, path, c)));
    } catch (e) {
      if (e.message !== "auth") cell.replaceChildren(el("p", { class: "error", role: "alert" }, e.message));
    }
  }

  function toggleInfo(store, path) {
    const key = `${store}:${path}`;
    if (openInfo.has(key)) openInfo.delete(key);
    else openInfo.add(key);
    renderInstalled();
    if (openInfo.has(key)) loadInfo(store, path);
  }

  function renderInstalled() {
    const total = overview.stores.reduce((n, s) => n + s.files.length, 0);
    $("installed-note").textContent = `${total} files`;
    $("installed").replaceChildren(...overview.stores.map((s) => {
      const bytes = s.files.reduce((n, f) => n + f.sizeBytes, 0);
      const rows = s.files.flatMap((f) => [
        el("tr", {},
          el("td", { class: "path" }, f.path, f.partial ? el("span", { class: "tag warn" }, "partial") : null, f.link ? el("span", { class: "tag" }, "cache link") : null,
            f.usedBy.length ? el("span", { class: "tag ok" }, `used by ${f.usedBy.join(", ")}`) : null),
          el("td", { class: "num" }, fmtBytes(f.sizeBytes)),
          el("td", { class: "act" },
            /\.gguf$/i.test(f.name) && !f.partial ? el("button", { type: "button", class: "btn btn-ghost", "aria-expanded": String(openInfo.has(`${s.id}:${f.path}`)), onclick: () => toggleInfo(s.id, f.path) }, "Info") : null,
            confirmButton({
            label: "Delete",
            confirmLabel: f.usedBy.length ? "Delete anyway" : "Confirm",
            onConfirm: () => act(`deleting ${f.name}...`, async () => {
              await api(`/api/models/files?store=${encodeURIComponent(s.id)}&path=${encodeURIComponent(f.path)}${f.usedBy.length ? "&force=true" : ""}`, "DELETE");
              await refreshAll();
              return `deleted ${f.path}`;
            }),
          }))),
        openInfo.has(`${s.id}:${f.path}`) ? el("tr", { class: "info-row-wrap" }, el("td", { colspan: "3", id: infoId(s.id, f.path) }, el("span", { class: "host", role: "status" }, "reading the header..."))) : null,
      ].filter(Boolean));
      return el("div", { class: "store" },
        el("h3", { class: "store-title" }, s.label, el("span", { class: "comment-inline" }, `${s.files.length} files, ${fmtGiB(bytes)}`)),
        s.files.length
          ? el("table", { class: "table", "aria-label": `${s.label} models` }, el("thead", {}, el("tr", {}, el("th", { scope: "col" }, "file"), el("th", { scope: "col", class: "num" }, "size"), el("th", { scope: "col" }, el("span", { class: "sr-only" }, "actions")))), el("tbody", {}, ...rows))
          : el("p", { class: "desc" }, "no model files yet"));
    }));
  }

  // ---- benchmarks ----
  const fmtTps = (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));
  const fmtWhen = (iso) => new Date(iso).toLocaleString([], { dateStyle: "short", timeStyle: "short" });
  const ctxOf = (r) => r.settings.c ?? r.settings["ctx-size"] ?? "default";

  /** Poll while a benchmark runs, redraw the presets when it ends */
  function watchBench() {
    clearTimeout(benchTimer);
    if (!visible || bench.job?.status !== "running") return;
    benchTimer = setTimeout(async () => {
      try {
        const was = bench.job;
        bench = await api("/api/models/bench");
        if (bench.job?.status !== "running") {
          renderPresets();
          if (bench.job?.status === "failed") say(`benchmark of ${was.preset} failed: ${bench.job.error}`, "error");
          else say(`benchmark of ${was.preset} done`, "ok");
        }
      } catch (e) {
        if (e.message === "auth") return;
      }
      watchBench();
    }, 2000);
  }

  function benchBlock(name, entries) {
    const list = bench.results[name] ?? [];
    const running = bench.job?.status === "running";
    const mine = running && bench.job.preset === name;
    const latest = list[0];
    const merged = JSON.stringify(Object.entries({ ...presets.defaults, ...entries }).sort());
    const stale = latest && JSON.stringify(Object.entries(latest.settings).sort()) !== merged;
    const start = () => act(`starting benchmark of ${name}...`, async () => {
      bench = { ...bench, job: await api(`/api/models/presets/${encodeURIComponent(name)}/bench`, "POST") };
      renderPresets();
      watchBench();
      return "";
    });
    return el("div", { class: "bench", "aria-label": `benchmark ${name}` },
      el("div", { class: "bench-line" },
        el("span", { class: "label" }, "speed"),
        mine ? el("span", { class: "host", role: "status" }, "measuring... the first request loads the model, this can take a few minutes")
          : latest ? el("span", {}, el("strong", {}, `${fmtTps(latest.generationTps)} tok/s`), ` generation · ${fmtTps(latest.promptTps)} tok/s prompt · ${latest.quant ?? "quant ?"} · ctx ${ctxOf(latest)} · ${fmtWhen(latest.at)}`)
          : el("span", { class: "host" }, "not measured yet"),
        stale ? el("span", { class: "badge failed" }, "preset changed since") : null,
        el("button", { type: "button", class: "btn btn-ghost", disabled: running || !overview.presets.running, title: overview.presets.running ? "" : "llama.cpp is not running", onclick: start }, list.length ? "Run again" : "Benchmark")),
      list.length > 1 ? el("details", {}, el("summary", {}, `history (${list.length})`),
        el("ul", { class: "problems bench-history" }, ...list.map((r) => el("li", {}, `${fmtWhen(r.at)}: ${fmtTps(r.generationTps)} tok/s generation, ${fmtTps(r.promptTps)} prompt, ${r.quant ?? "?"}, ctx ${ctxOf(r)}`)))) : null);
  }

  /** All measured presets side by side, fastest first, so quants and context sizes can be compared */
  function benchTable() {
    const rows = presets.presets.map((p) => ({ name: p.name, r: bench.results[p.name]?.[0] })).filter((x) => x.r).sort((a, b) => b.r.generationTps - a.r.generationTps);
    if (rows.length < 2) return null;
    const th = (t) => el("th", { scope: "col" }, t);
    return el("article", { class: "card", "aria-label": "benchmark comparison" },
      el("div", { class: "card-head" }, el("h3", { class: "card-title" }, "speed comparison"), el("span", { class: "host" }, "latest run per preset")),
      el("table", { class: "bench-table" },
        el("thead", {}, el("tr", {}, th("preset"), th("quant"), th("ctx"), th("generation tok/s"), th("prompt tok/s"), th("measured"))),
        el("tbody", {}, ...rows.map(({ name, r }) => el("tr", {}, el("td", {}, name), el("td", {}, r.quant ?? "?"), el("td", {}, ctxOf(r)), el("td", {}, fmtTps(r.generationTps)), el("td", {}, fmtTps(r.promptTps)), el("td", {}, fmtWhen(r.at)))))));
  }

  // ---- loaded model ----
  const fmtCtx = (m) => (m.ctx ? `context ${m.ctx.toLocaleString()} tokens${m.ctxSource === "preset" ? " (from the preset)" : ""}` : "context size unknown");

  function loadedBanner() {
    if (!loaded) return null;
    const body = !loaded.reachable
      ? el("span", {}, overview.presets.running ? "llama.cpp is not answering yet" : "llama.cpp is not running")
      : loaded.loaded.length
        ? el("span", {}, ...loaded.loaded.map((m) => el("span", { class: "loaded-model" }, el("strong", {}, m.id), ` ${fmtCtx(m)}`)))
        : el("span", {}, loaded.router ? "running, no model in memory yet (it loads on the first request or with Load)" : "running, no model reported");
    return el("div", { class: "alert", "data-kind": loaded.loaded.length ? "ok" : "warn", "aria-label": "loaded model" }, el("strong", {}, "loaded"), body);
  }

  const isLoaded = (name) => loaded?.loaded.some((m) => m.id === name);

  // ---- presets ----
  function keyOrder(entries) {
    const keys = Object.keys(entries);
    return [...PRESET_KEY_ORDER.filter((k) => keys.includes(k)), ...keys.filter((k) => !PRESET_KEY_ORDER.includes(k))];
  }

  function kvRow(rows, key, value, canRemove) {
    const id = nextId("kv");
    const input = el("input", { id, type: "text", value, "data-key": key, autocomplete: "off", spellcheck: "false", maxlength: "1000", ...(PATH_KEYS.has(key) ? { list: "model-paths" } : {}) });
    const row = el("div", { class: "kv" }, el("label", { class: "label", for: id }, key), input,
      canRemove ? el("button", { type: "button", class: "btn btn-ghost", "aria-label": `remove ${key}`, onclick: () => row.remove() }, "×") : el("span"));
    rows.append(row);
    return row;
  }

  const collect = (rows) => {
    const out = {};
    for (const input of rows.querySelectorAll("input[data-key]")) {
      const v = input.value.trim();
      if (v) out[input.dataset.key] = v;
    }
    return out;
  };

  function fitBlock(name) {
    const f = fits[name];
    if (!f) return null;
    if (f.error || !f.fit) return f.error ? el("div", { class: "bench-line", "aria-label": `memory fit ${name}` }, el("span", { class: "label" }, "memory"), el("span", { class: "host" }, `unknown: ${f.error}`)) : null;
    return el("div", { class: "bench-line", "aria-label": `memory fit ${name}` }, el("span", { class: "label" }, "memory"), fitBadge(f.fit), el("span", {}, `${f.info.architecture ?? "?"} ${f.info.parameters ? fmtParams(f.info.parameters) : ""} ${f.info.quant ?? ""}`.replace(/\s+/g, " ").trim(), ` · ${f.fit.summary}`));
  }

  function presetCard({ name, entries, problems }, { isDefaults = false } = {}) {
    const writable = presets.writable;
    const rows = el("div", { class: "kvs" });
    for (const k of keyOrder(entries)) kvRow(rows, k, entries[k], !(k === "model" && !isDefaults));

    const addKey = el("input", { type: "text", placeholder: "key, e.g. c", list: "preset-keys", "aria-label": "new setting name", autocomplete: "off", maxlength: "40" });
    const addVal = el("input", { type: "text", placeholder: "value", "aria-label": "new setting value", autocomplete: "off", maxlength: "1000" });
    const addBtn = el("button", { type: "button", class: "btn btn-ghost", onclick: () => {
      const k = addKey.value.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(k)) return say("setting names are lowercase letters, digits and -", "error");
      if (rows.querySelector(`input[data-key="${CSS.escape(k)}"]`)) return say(`"${k}" is already there`, "error");
      if (!addVal.value.trim()) return say("give the setting a value", "error");
      kvRow(rows, k, addVal.value.trim(), true);
      addKey.value = "";
      addVal.value = "";
    } }, "Add setting");

    const save = (restart) => act(`saving ${name}...`, async () => {
      const r = await api(`/api/models/presets/${encodeURIComponent(name)}`, "PUT", { entries: collect(rows), restart });
      await refreshAll();
      return r.restarted ? `saved ${name} and restarted ${presets.service}` : `saved ${name}`;
    });

    const load = () => act(`loading ${name}: switching or restarting ${presets.service}, this can take a few minutes...`, async () => {
      const r = await api(`/api/models/presets/${encodeURIComponent(name)}/load`, "POST");
      await refreshAll();
      const m = r.loaded.find((x) => x.id === name) ?? r.loaded[0];
      const what = r.action === "switched" ? `switched to llama mode` : r.action === "restarted" ? `restarted ${presets.service}` : "kept running";
      return m ? `${what}: ${m.id} loaded, ${fmtCtx(m)}` : `${what}, but no model is reported as loaded yet${r.wanted.ctx ? ` (preset asks for context ${r.wanted.ctx.toLocaleString()})` : ""}`;
    });

    return el("article", { class: "card preset", "aria-label": `preset ${name}` },
      el("div", { class: "card-head" }, el("h3", { class: isDefaults ? "card-title" : "card-title ident" }, isDefaults ? "defaults" : name, isDefaults ? el("span", { class: "host" }, "applies to every preset") : null, !isDefaults && isLoaded(name) ? el("span", { class: "badge ready" }, el("i", { class: "dot" }), "loaded") : null),
        problems.length ? el("span", { class: "badge failed" }, el("i", { class: "dot" }), `${problems.length} problem${problems.length > 1 ? "s" : ""}`) : el("span", { class: "badge ready" }, el("i", { class: "dot" }), "ok")),
      problems.length ? el("ul", { class: "problems" }, ...problems.map((p) => el("li", {}, p))) : null,
      isDefaults ? null : fitBlock(name),
      isDefaults ? null : benchBlock(name, entries),
      rows,
      el("div", { class: "kv add" }, addKey, addVal, addBtn),
      el("div", { class: "actions" },
        isDefaults ? null : fits[name]?.fit?.verdict === "too-big" && !problems.length
          ? confirmButton({ label: "Load", confirmLabel: "Load anyway: may run out of memory", className: "btn btn-danger", onConfirm: load })
          : el("button", { type: "button", class: "btn btn-primary", disabled: problems.length > 0, title: problems.length ? "fix the problems first" : "", onclick: load }, isLoaded(name) ? "Reload" : "Load"),
        el("button", { type: "button", class: "btn", disabled: !writable, onclick: () => save(false) }, "Save"),
        overview.presets.running ? el("button", { type: "button", class: "btn", disabled: !writable, onclick: () => save(true) }, `Save and restart ${presets.service}`) : null,
        isDefaults ? null : confirmButton({ label: "Delete preset", disabled: !writable, onConfirm: () => act(`removing ${name}...`, async () => {
          await api(`/api/models/presets/${encodeURIComponent(name)}`, "DELETE");
          await refreshAll();
          return `removed ${name}`;
        }) })));
  }

  function newPresetCard() {
    const name = el("input", { id: "np-name", type: "text", required: true, placeholder: "my-model", autocomplete: "off", maxlength: "64", pattern: "[A-Za-z0-9][A-Za-z0-9._\\-]*" });
    const model = el("input", { id: "np-model", type: "text", required: true, list: "model-paths", placeholder: `${presets.containerPrefix}/…/model.gguf`, autocomplete: "off", maxlength: "1000" });
    const ctx = el("input", { id: "np-c", type: "text", inputmode: "numeric", placeholder: "context size, e.g. 32768", autocomplete: "off", maxlength: "10" });
    const form = el("form", { class: "card preset new", "aria-label": "new preset" },
      el("div", { class: "card-head" }, el("h3", { class: "card-title" }, "new preset")),
      el("div", { class: "form-grid" },
        el("div", { class: "field" }, el("label", { class: "label", for: "np-name" }, "name"), name),
        el("div", { class: "field wide" }, el("label", { class: "label", for: "np-model" }, "model file"), model),
        el("div", { class: "field" }, el("label", { class: "label", for: "np-c" }, "context (optional)"), ctx),
        el("div", { class: "field" }, el("button", { type: "submit", class: "btn btn-primary", disabled: !presets.writable }, "Create"))));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const entries = { model: model.value.trim(), "load-on-startup": "false" };
      if (ctx.value.trim()) entries.c = ctx.value.trim();
      act(`creating ${name.value}...`, async () => {
        await api("/api/models/presets", "POST", { name: name.value.trim(), entries });
        await refreshAll();
        return `created ${name.value}`;
      });
    });
    return form;
  }

  function renderPresets() {
    const section = $("presets-section");
    if (!overview.presets.enabled) { section.hidden = true; return; }
    section.hidden = false;
    const box = $("presets");
    if (!presets) { box.replaceChildren(el("p", { class: "error", role: "alert" }, presetsError || "presets are not available")); return; }
    const hint = !presets.writable
      ? el("div", { class: "alert", "data-kind": "error", role: "alert" }, el("strong", {}, "read only"), "ai-switch cannot write the preset file. Give the user it runs as write access to it (the file, not only its folder), then reload.")
      : null;
    $("model-paths").replaceChildren(...presets.modelPaths.map((p) => el("option", { value: p })));
    box.replaceChildren(...[hint, loadedBanner(), benchTable(), presetCard({ name: "*", entries: presets.defaults, problems: [] }, { isDefaults: true }), ...presets.presets.map((p) => presetCard(p)), newPresetCard()].filter(Boolean));
  }

  function render() {
    if (!overview) return;
    renderStorage();
    renderForm();
    renderDownloads();
    renderInstalled();
    renderPresets();
  }

  return {
    /** True when the server has model management configured */
    async available() {
      try {
        await api("/api/models/downloads");
        return true;
      } catch (e) {
        if (e.message === "auth") throw e;
        return false;
      }
    },
    async show() {
      visible = true;
      say("");
      await refreshAll();
      lastActive = new Set(overview.downloads.filter((d) => d.status === "queued" || d.status === "downloading").map((d) => d.id));
      pollDownloads();
    },
    hide() {
      visible = false;
      clearTimeout(pollTimer);
      clearTimeout(benchTimer);
    },
    reset() {
      visible = false;
      clearTimeout(pollTimer);
      clearTimeout(benchTimer);
      overview = null;
      presets = null;
      bench = { results: {}, job: null };
      loaded = null;
      fits = {};
      openInfo.clear();
      for (const id of ["storage", "downloads", "installed", "presets", "dl-form", "model-paths"]) $(id)?.replaceChildren();
      say("");
    },
  };
}
