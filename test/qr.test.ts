import * as jsqrModule from "jsqr";
import { describe, expect, it } from "vitest";
import { otpauthUrl, generateTotpSecret } from "../src/auth/totp.js";
// jsqr ships CJS with `export =` typing
const jsQR = ((jsqrModule as unknown as { default?: unknown }).default ?? jsqrModule) as typeof import("jsqr").default;
// @ts-expect-error plain browser module without types
import { qrMatrix } from "../public/qr.js";

/** Renders the matrix to pixels with a quiet zone and decodes it with an independent decoder. */
function decode(text: string): { data: string; size: number } | null {
  const m: boolean[][] = qrMatrix(text);
  const scale = 6;
  const quiet = 4;
  const n = (m.length + 2 * quiet) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  m.forEach((row, y) => row.forEach((dark, x) => {
    if (!dark) return;
    for (let i = 0; i < scale; i++) for (let j = 0; j < scale; j++) {
      const k = (((y + quiet) * scale + i) * n + (x + quiet) * scale + j) * 4;
      px[k] = px[k + 1] = px[k + 2] = 0;
    }
  }));
  const r = jsQR(px, n, n);
  return r ? { data: r.data, size: m.length } : null;
}

describe("qr encoder", () => {
  it("round-trips an authenticator setup link", () => {
    const url = otpauthUrl({ issuer: "ai-switch", account: "robin", secret: generateTotpSecret() });
    expect(decode(url)?.data).toBe(url);
  });

  it("round-trips across versions 1 to 10, including unicode", () => {
    const sizes = new Set<number>();
    for (const text of ["a", "hello world", "x".repeat(100), "é✓ unicode ".repeat(8), "y".repeat(150), "z".repeat(213)]) {
      const r = decode(text);
      expect(r?.data).toBe(text);
      sizes.add(r!.size);
    }
    expect(sizes.size).toBeGreaterThanOrEqual(5);
  });

  it("refuses text that does not fit", () => {
    expect(() => qrMatrix("q".repeat(300))).toThrow(/too long/);
  });
});
