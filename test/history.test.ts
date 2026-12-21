import { describe, expect, it } from "vitest";
import { StatusHistory } from "../src/history.js";
import type { Status } from "../src/service.js";
import { fakeMemory } from "./helpers.js";

const status = (mode: string | null, availGiB = 26): Status => ({
  mode, modes: [], containers: [], busy: false,
  memory: { ...fakeMemory, ramAvailableBytes: availGiB * 1024 ** 3 },
});

describe("StatusHistory", () => {
  it("records used memory and derives mode changes", () => {
    let now = 1_000_000;
    const h = new StatusHistory(async () => status("llama"), 60_000, 3_600_000, () => now);
    for (const m of ["llama", "llama", "comfy", null]) { h.add(status(m)); now += 60_000; }
    const v = h.view();
    expect(v.samples).toHaveLength(4);
    expect(v.samples[0]!.ramUsed).toBe(6 * 1024 ** 3);
    expect(v.ramTotal).toBe(32 * 1024 ** 3);
    expect(v.changes.map((c) => [c.from, c.to])).toEqual([["llama", "comfy"], ["comfy", null]]);
  });

  it("overwrites the oldest sample once full and drops samples outside the window", () => {
    let now = 0;
    const h = new StatusHistory(async () => status("a"), 1000, 5000, () => now); // 5 slots
    for (let i = 0; i < 8; i++) { h.add(status("a")); now += 1000; }
    const v = h.view();
    expect(v.samples.length).toBeLessThanOrEqual(5);
    expect(v.samples.map((s) => s.t)).toEqual([...v.samples.map((s) => s.t)].sort((a, b) => a - b));
    expect(v.samples[0]!.t).toBe(3000);
    now += 10_000;
    expect(h.view().samples).toHaveLength(0);
  });

  it("skips a failing read and null counters stay null", async () => {
    const h = new StatusHistory(async () => { throw new Error("docker down"); });
    await h.sample();
    expect(h.view().samples).toEqual([]);
    h.add({ ...status("a"), memory: { ...fakeMemory, ramTotalBytes: null, ramAvailableBytes: null } });
    expect(h.view().samples[0]!.ramUsed).toBeNull();
  });
});
