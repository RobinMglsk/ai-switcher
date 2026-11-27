import { readFile } from "node:fs/promises";

export interface MemoryInfo {
  ramTotalBytes: number | null;
  ramAvailableBytes: number | null;
  /** Memory carved out for the GPU (BIOS "VRAM") */
  vramTotalBytes: number | null;
  vramUsedBytes: number | null;
  /** Shared system memory the GPU can map (GTT) */
  gttTotalBytes: number | null;
  gttUsedBytes: number | null;
}

export function parseMeminfo(text: string): { total: number | null; available: number | null } {
  const kb = (key: string): number | null => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : null;
  };
  return { total: kb("MemTotal"), available: kb("MemAvailable") };
}

async function readNumber(path: string): Promise<number | null> {
  try {
    const n = Number((await readFile(path, "utf8")).trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

export interface SystemReader {
  memory(): Promise<MemoryInfo>;
}

export class LinuxSystemReader implements SystemReader {
  constructor(
    private readonly meminfoPath = "/proc/meminfo",
    private readonly gpuDevicePath = "/sys/class/drm/card0/device",
  ) {}

  async memory(): Promise<MemoryInfo> {
    let total: number | null = null;
    let available: number | null = null;
    try {
      ({ total, available } = parseMeminfo(await readFile(this.meminfoPath, "utf8")));
    } catch {
      /* not on Linux */
    }
    const g = this.gpuDevicePath;
    const [vt, vu, gt, gu] = await Promise.all([
      readNumber(`${g}/mem_info_vram_total`),
      readNumber(`${g}/mem_info_vram_used`),
      readNumber(`${g}/mem_info_gtt_total`),
      readNumber(`${g}/mem_info_gtt_used`),
    ]);
    return {
      ramTotalBytes: total,
      ramAvailableBytes: available,
      vramTotalBytes: vt,
      vramUsedBytes: vu,
      gttTotalBytes: gt,
      gttUsedBytes: gu,
    };
  }
}
