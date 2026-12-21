import type { Status } from "./service.js";

/** One point of the status history. Byte counters are null when the box does not report them. */
export interface HistorySample {
  /** epoch ms */
  t: number;
  /** active mode id, null when no mode matches */
  mode: string | null;
  ramUsed: number | null;
  vramUsed: number | null;
  gttUsed: number | null;
}

export interface HistoryView {
  intervalMs: number;
  windowMs: number;
  ramTotal: number | null;
  vramTotal: number | null;
  gttTotal: number | null;
  samples: HistorySample[];
  /** each time the mode differs from the sample before it (`from` is null for the first sample after a restart) */
  changes: { t: number; from: string | null; to: string | null }[];
}

export const HISTORY_INTERVAL_MS = 60_000;
export const HISTORY_WINDOW_MS = 24 * 3_600_000;

/**
 * A fixed-size ring buffer of status samples (one per minute, the last 24 hours = 1440 points, well under 100 KB).
 * Kept in memory on purpose: it starts empty after a restart, which the chart shows as a gap.
 */
export class StatusHistory {
  private readonly buf: (HistorySample | undefined)[];
  private next = 0;
  private count = 0;
  private totals = { ramTotal: null as number | null, vramTotal: null as number | null, gttTotal: null as number | null };
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly read: () => Promise<Status>,
    readonly intervalMs = HISTORY_INTERVAL_MS,
    readonly windowMs = HISTORY_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {
    this.buf = new Array<HistorySample | undefined>(Math.max(1, Math.ceil(windowMs / intervalMs)));
  }

  add(s: Status): void {
    const m = s.memory;
    this.totals = { ramTotal: m.ramTotalBytes, vramTotal: m.vramTotalBytes, gttTotal: m.gttTotalBytes };
    this.buf[this.next] = {
      t: this.now(),
      mode: s.mode,
      ramUsed: m.ramTotalBytes !== null && m.ramAvailableBytes !== null ? m.ramTotalBytes - m.ramAvailableBytes : null,
      vramUsed: m.vramUsedBytes,
      gttUsed: m.gttUsedBytes,
    };
    this.next = (this.next + 1) % this.buf.length;
    this.count = Math.min(this.count + 1, this.buf.length);
  }

  /** Take one sample now. A failing read (docker down) is skipped: the chart just has a gap. */
  async sample(): Promise<void> {
    try {
      this.add(await this.read());
    } catch {
      /* skip this tick */
    }
  }

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => void this.sample(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  view(): HistoryView {
    const since = this.now() - this.windowMs;
    const samples: HistorySample[] = [];
    for (let i = 0; i < this.count; i++) {
      const s = this.buf[(this.next - this.count + i + this.buf.length) % this.buf.length]!;
      if (s.t >= since) samples.push(s);
    }
    const changes: HistoryView["changes"] = [];
    samples.forEach((s, i) => {
      const prev = i ? samples[i - 1]!.mode : undefined;
      if (i && s.mode !== prev) changes.push({ t: s.t, from: prev ?? null, to: s.mode });
    });
    return { intervalMs: this.intervalMs, windowMs: this.windowMs, ...this.totals, samples, changes };
  }
}
