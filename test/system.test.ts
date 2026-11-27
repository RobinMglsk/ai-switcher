import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LinuxSystemReader, parseMeminfo } from "../src/system.js";

describe("system", () => {
  it("parses /proc/meminfo", () => {
    const r = parseMeminfo("MemTotal:       31960832 kB\nMemFree: 1 kB\nMemAvailable:   27629380 kB\n");
    expect(r).toEqual({ total: 31960832 * 1024, available: 27629380 * 1024 });
  });

  it("returns nulls for unparsable input", () => {
    expect(parseMeminfo("garbage")).toEqual({ total: null, available: null });
  });

  it("reads GPU counters and tolerates missing files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aisys-"));
    try {
      writeFileSync(join(dir, "meminfo"), "MemTotal: 1024 kB\nMemAvailable: 512 kB\n");
      writeFileSync(join(dir, "mem_info_vram_total"), "1000\n");
      writeFileSync(join(dir, "mem_info_vram_used"), "100\n");
      const m = await new LinuxSystemReader(join(dir, "meminfo"), dir).memory();
      expect(m).toMatchObject({
        ramTotalBytes: 1024 * 1024,
        ramAvailableBytes: 512 * 1024,
        vramTotalBytes: 1000,
        vramUsedBytes: 100,
        gttTotalBytes: null,
        gttUsedBytes: null,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns nulls when nothing is readable", async () => {
    const m = await new LinuxSystemReader("/nonexistent", "/nonexistent").memory();
    expect(Object.values(m).every((v) => v === null)).toBe(true);
  });
});
