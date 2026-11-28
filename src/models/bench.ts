import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError } from "../service.js";

/** The same short prompt every time, so results of different quants and context sizes can be compared. */
export const BENCH_PROMPT =
  "You are a lighthouse keeper on a remote island. Describe in detail, in plain prose, how you spend an ordinary day: " +
  "the early morning check of the lamp and the glass, the weather logs, repairs to the gallery railing, the supply boat " +
  "that comes once a week, and the long quiet evening before the light is lit. Keep a calm, observant tone.";
export const BENCH_MAX_TOKENS = 128;
/** One discarded run first (it also loads the model), then these */
export const BENCH_RUNS = 3;
const KEEP_RESULTS = 10;

export interface BenchRun {
  promptTps: number;
  generationTps: number;
}

export interface BenchResult {
  at: string;
  /** Prompt processing and token generation speed, mean of the measured runs */
  promptTps: number;
  generationTps: number;
  promptTokens: number;
  generationTokens: number;
  runs: BenchRun[];
  /** The preset (defaults merged in) as it was when measured */
  settings: Record<string, string>;
  /** Quantisation read from the file name, e.g. Q4_K_M */
  quant: string | null;
}

export interface BenchJob {
  preset: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt?: string;
  error?: string;
}

export interface BenchState {
  results: Record<string, BenchResult[]>;
  job: BenchJob | null;
}

export function quantOf(model: string | undefined): string | null {
  const m = /(?:^|[-_.])(I?Q\d(?:_[A-Z0-9]+)*|MXFP4|BF16|F16|F32)(?=[-_.]|$)/i.exec(model?.split("/").pop() ?? "");
  return m ? m[1]!.toUpperCase() : null;
}

interface Timings {
  prompt_n?: unknown;
  prompt_per_second?: unknown;
  predicted_n?: unknown;
  predicted_per_second?: unknown;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

export interface BenchOptions {
  /** Where results are kept (JSON, next to the preset backups) */
  file: string | undefined;
  /** Base URL of the llama.cpp server as seen from this service, or undefined when unknown */
  baseUrl: () => string | undefined;
  isRunning: () => Promise<boolean>;
  /** The preset with the defaults merged in, or throws 404 */
  settingsOf: (preset: string) => Promise<Record<string, string>>;
  fetchFn?: typeof fetch;
  /** Per request: loading a big model on first use can take minutes */
  timeoutMs?: number;
}

export class BenchService {
  private job: BenchJob | null = null;
  private starting = false;
  private cache: Record<string, BenchResult[]> | undefined;
  private writing: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: BenchOptions) {}

  private async load(): Promise<Record<string, BenchResult[]>> {
    if (this.cache) return this.cache;
    let data: Record<string, BenchResult[]> = {};
    if (this.opts.file) {
      try {
        const raw = JSON.parse(await readFile(this.opts.file, "utf8")) as { presets?: Record<string, BenchResult[]> };
        if (raw.presets && typeof raw.presets === "object") data = raw.presets;
      } catch {
        /* missing or unreadable: start empty, the next run rewrites it */
      }
    }
    return (this.cache = data);
  }

  private persist(data: Record<string, BenchResult[]>): Promise<void> {
    const file = this.opts.file;
    if (!file) return Promise.resolve();
    const run = this.writing.then(async () => {
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify({ version: 1, presets: data }, null, 2) + "\n", { mode: 0o600 });
      await rename(tmp, file);
    });
    this.writing = run.catch(() => undefined);
    return run;
  }

  async state(): Promise<BenchState> {
    return { results: await this.load(), job: this.job };
  }

  /** Forget the results of a preset that was removed */
  async forget(preset: string): Promise<void> {
    const data = await this.load();
    if (!(preset in data)) return;
    delete data[preset];
    await this.persist(data);
  }

  /** Starts a benchmark in the background; progress and the outcome are in state().job */
  async start(preset: string): Promise<BenchJob> {
    if (this.starting || this.job?.status === "running") throw new AppError(`a benchmark of "${this.job?.preset ?? preset}" is already running`, 409);
    if (!this.opts.baseUrl()) throw new AppError("the llama.cpp container has no health or url address configured to benchmark against", 400);
    this.starting = true;
    let settings: Record<string, string>;
    try {
      settings = await this.opts.settingsOf(preset);
      if (!(await this.opts.isRunning())) throw new AppError("llama.cpp is not running: switch to llama mode first", 409);
    } finally {
      this.starting = false;
    }
    const job: BenchJob = { preset, status: "running", startedAt: new Date().toISOString() };
    this.job = job;
    void this.run(job, settings).then(
      () => {
        job.status = "done";
        job.finishedAt = new Date().toISOString();
      },
      (e: unknown) => {
        job.status = "failed";
        job.finishedAt = new Date().toISOString();
        job.error = e instanceof Error ? e.message : String(e);
      },
    );
    return job;
  }

  private async once(base: string, preset: string): Promise<{ run: BenchRun; promptTokens: number; generationTokens: number }> {
    const f = this.opts.fetchFn ?? fetch;
    let res: Response;
    try {
      res = await f(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: preset,
          messages: [{ role: "user", content: BENCH_PROMPT }],
          max_tokens: BENCH_MAX_TOKENS,
          temperature: 0,
          stream: false,
          cache_prompt: false,
        }),
        signal: AbortSignal.timeout(this.opts.timeoutMs ?? 15 * 60_000),
      });
    } catch (e) {
      throw new Error(`could not reach llama.cpp: ${e instanceof Error ? e.message : String(e)}`);
    }
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string };
        msg = typeof j.error === "string" ? j.error : (j.error?.message ?? msg);
      } catch {
        /* keep the raw text */
      }
      throw new Error(`llama.cpp answered HTTP ${res.status}: ${msg}`);
    }
    let timings: Timings | undefined;
    try {
      timings = (JSON.parse(text) as { timings?: Timings }).timings;
    } catch {
      /* handled below */
    }
    const pp = num(timings?.prompt_per_second);
    const tg = num(timings?.predicted_per_second);
    if (pp === null || tg === null) throw new Error("llama.cpp did not report timings in its answer");
    return { run: { promptTps: pp, generationTps: tg }, promptTokens: num(timings?.prompt_n) ?? 0, generationTokens: num(timings?.predicted_n) ?? 0 };
  }

  private async run(job: BenchJob, settings: Record<string, string>): Promise<void> {
    const base = this.opts.baseUrl()!;
    await this.once(base, job.preset); // warm-up: loads the model, not counted
    const runs: BenchRun[] = [];
    let last: Awaited<ReturnType<BenchService["once"]>> | undefined;
    for (let i = 0; i < BENCH_RUNS; i++) {
      last = await this.once(base, job.preset);
      runs.push({ promptTps: round(last.run.promptTps), generationTps: round(last.run.generationTps) });
    }
    const mean = (k: keyof BenchRun) => round(runs.reduce((s, r) => s + r[k], 0) / runs.length);
    const result: BenchResult = {
      at: new Date().toISOString(),
      promptTps: mean("promptTps"),
      generationTps: mean("generationTps"),
      promptTokens: last!.promptTokens,
      generationTokens: last!.generationTokens,
      runs,
      settings,
      quant: quantOf(settings.model),
    };
    const data = await this.load();
    data[job.preset] = [result, ...(data[job.preset] ?? [])].slice(0, KEEP_RESULTS);
    await this.persist(data);
  }
}
