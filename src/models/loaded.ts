export interface LoadedModel {
  /** Preset name (router mode) or model file name */
  id: string;
  /** Context size in tokens, null when llama.cpp does not say and the preset has no c */
  ctx: number | null;
  /** Where ctx came from: the running server, or only the preset file */
  ctxSource: "server" | "preset" | null;
}

export interface LoadedState {
  /** llama.cpp answered */
  reachable: boolean;
  /** llama.cpp router mode (models.ini): several presets, loaded on demand */
  router: boolean;
  loaded: LoadedModel[];
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : null);

async function getJson(f: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const res = await f(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** "-c 8192" / "--ctx-size=8192" in the argument list llama.cpp reports for a loaded router model */
function ctxFromArgs(args: unknown): number | null {
  if (!Array.isArray(args)) return null;
  const a = args.map(String);
  for (let i = 0; i < a.length; i++) {
    const m = /^(?:-c|--ctx-size)(?:=(\d+))?$/.exec(a[i]!);
    if (m) return num(Number(m[1] ?? a[i + 1]));
  }
  return null;
}

/**
 * Asks llama.cpp what it has in memory. Router mode lists its presets with a status; a plain server has
 * exactly one model. The context size is taken from the server (props) first, then the preset.
 */
export async function readLoaded(
  base: string | undefined,
  settingsOf: (preset: string) => Promise<Record<string, string>>,
  f: typeof fetch = fetch,
  timeoutMs = 4000,
): Promise<LoadedState> {
  const none: LoadedState = { reachable: false, router: false, loaded: [] };
  if (!base) return none;

  const fromPreset = async (id: string): Promise<number | null> => {
    const c = Number((await settingsOf(id).catch(() => ({})) as Record<string, string>).c);
    return num(c);
  };
  const withCtx = async (id: string, fromServer: number | null): Promise<LoadedModel> => {
    if (fromServer !== null) return { id, ctx: fromServer, ctxSource: "server" };
    const p = await fromPreset(id);
    return { id, ctx: p, ctxSource: p === null ? null : "preset" };
  };

  let list: unknown;
  try {
    list = await getJson(f, `${base}/models`, timeoutMs);
  } catch {
    list = undefined;
  }
  const data = (list as { data?: unknown } | undefined)?.data;
  if (Array.isArray(data) && data.some((m) => (m as { status?: unknown })?.status !== undefined)) {
    const loaded: LoadedModel[] = [];
    for (const m of data as { id?: unknown; status?: { value?: unknown; args?: unknown } }[]) {
      if (typeof m.id !== "string" || m.status?.value !== "loaded") continue;
      let ctx = ctxFromArgs(m.status.args);
      try {
        const props = (await getJson(f, `${base}/props?model=${encodeURIComponent(m.id)}`, timeoutMs)) as { default_generation_settings?: { n_ctx?: unknown } };
        ctx = num(props.default_generation_settings?.n_ctx) ?? ctx;
      } catch {
        /* keep what the arguments said */
      }
      loaded.push(await withCtx(m.id, ctx));
    }
    return { reachable: true, router: true, loaded };
  }

  try {
    const props = (await getJson(f, `${base}/props`, timeoutMs)) as { model_path?: unknown; default_generation_settings?: { n_ctx?: unknown } };
    const path = typeof props.model_path === "string" ? props.model_path : "";
    const id = path.split("/").pop() || "model";
    return { reachable: true, router: false, loaded: [{ id, ctx: num(props.default_generation_settings?.n_ctx), ctxSource: num(props.default_generation_settings?.n_ctx) === null ? null : "server" }] };
  } catch {
    // /props failed: is the server up at all?
    try {
      await getJson(f, `${base}/health`, timeoutMs);
      return { reachable: true, router: false, loaded: [] };
    } catch {
      return none;
    }
  }
}

/** Router mode: load a preset now instead of on the first request. Resolves false when the server has no such endpoint. */
export async function requestLoad(base: string, preset: string, f: typeof fetch = fetch, timeoutMs = 15 * 60_000): Promise<boolean> {
  let res: Response;
  try {
    res = await f(`${base}/models/load`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: preset }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`could not reach llama.cpp: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (res.status === 404 || res.status === 405) return false;
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200);
    let msg = text;
    try {
      const j = JSON.parse(text) as { error?: { message?: string } | string };
      msg = typeof j.error === "string" ? j.error : (j.error?.message ?? msg);
    } catch {
      /* raw text */
    }
    throw new Error(`llama.cpp could not load ${preset}: HTTP ${res.status} ${msg}`);
  }
  return true;
}
