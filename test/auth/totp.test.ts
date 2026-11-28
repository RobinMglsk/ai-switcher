import { describe, expect, it } from "vitest";
import { STEP_SECONDS, base32Decode, base32Encode, generateTotpSecret, hotp, otpauthUrl, stepAt, totpAt, verifyTotp } from "../../src/auth/totp.js";

// RFC 6238 appendix B, SHA-1: the shared secret is the ASCII string "12345678901234567890"
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("base32", () => {
  it("matches the RFC 4648 test vectors", () => {
    for (const [plain, enc] of [["", ""], ["f", "MY"], ["fo", "MZXQ"], ["foo", "MZXW6"], ["foob", "MZXW6YQ"], ["fooba", "MZXW6YTB"], ["foobar", "MZXW6YTBOI"]] as const) {
      expect(base32Encode(Buffer.from(plain))).toBe(enc);
      expect(base32Decode(enc).toString()).toBe(plain);
    }
  });
  it("round trips random bytes", () => {
    for (let n = 1; n < 40; n++) {
      const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 37 + n) % 256));
      expect(base32Decode(base32Encode(b)).equals(b)).toBe(true);
    }
  });
  it("ignores case, spaces, dashes and padding when decoding", () => {
    expect(base32Decode("mzxw 6ytb-oi======").toString()).toBe("foobar");
  });
  it("rejects characters outside the alphabet", () => {
    expect(() => base32Decode("MZXW1")).toThrow(/invalid base32/);
    expect(() => base32Decode("hello!")).toThrow();
  });
});

describe("HOTP/TOTP against the RFC test vectors", () => {
  // RFC 4226 appendix D (counter, 6 digits)
  it.each([[0, "755224"], [1, "287082"], [2, "359152"], [3, "969429"], [4, "338314"], [5, "254676"], [6, "287922"], [7, "162583"], [8, "399871"], [9, "520489"]])("HOTP counter %i is %s", (counter, code) => {
    expect(hotp(Buffer.from("12345678901234567890"), counter)).toBe(code);
  });

  // RFC 6238 appendix B: 8-digit codes, last 6 digits are what an authenticator shows
  it.each([[59, "94287082"], [1111111109, "07081804"], [1111111111, "14050471"], [1234567890, "89005924"], [2000000000, "69279037"], [20000000000, "65353130"]])("time %i gives %s", (t, code8) => {
    expect(totpAt(RFC_SECRET, t * 1000, 8)).toBe(code8);
    expect(totpAt(RFC_SECRET, t * 1000, 6)).toBe(code8.slice(2));
  });

  it("uses 30 second steps", () => {
    expect(STEP_SECONDS).toBe(30);
    expect(stepAt(59_999)).toBe(1);
    expect(stepAt(60_000)).toBe(2);
  });
});

describe("verifyTotp", () => {
  const now = 1_111_111_109_000; // step 37037036
  const step = stepAt(now);

  it("accepts the current code and returns its step", () => {
    expect(verifyTotp(RFC_SECRET, "081804", now)).toBe(step);
    expect(verifyTotp(RFC_SECRET, "081 804", now)).toBe(step); // spaces from copy and paste
  });

  it("accepts one step of clock drift either way, and no more", () => {
    const at = (s: number) => totpAt(RFC_SECRET, s * STEP_SECONDS * 1000);
    expect(verifyTotp(RFC_SECRET, at(step - 1), now)).toBe(step - 1);
    expect(verifyTotp(RFC_SECRET, at(step + 1), now)).toBe(step + 1);
    expect(verifyTotp(RFC_SECRET, at(step - 2), now)).toBeNull();
    expect(verifyTotp(RFC_SECRET, at(step + 2), now)).toBeNull();
  });

  it("refuses a code that was already used (replay)", () => {
    expect(verifyTotp(RFC_SECRET, "081804", now, step)).toBeNull(); // the same step again
    expect(verifyTotp(RFC_SECRET, "081804", now, step - 1)).toBe(step);
    // an older step in the window cannot be used after a newer one was
    const previous = totpAt(RFC_SECRET, (step - 1) * STEP_SECONDS * 1000);
    expect(verifyTotp(RFC_SECRET, previous, now, step)).toBeNull();
  });

  it("refuses wrong, malformed and empty codes", () => {
    for (const bad of ["000000", "081805", "08180", "0818044", "abcdef", "", " ", "08-18-04", "0x1234"]) expect(verifyTotp(RFC_SECRET, bad, now), bad).toBeNull();
  });

  it("does not accept a code for another secret", () => {
    expect(verifyTotp(generateTotpSecret(), "081804", now)).toBeNull();
  });
});

describe("secrets and provisioning", () => {
  it("generates 160 bit secrets in base32", () => {
    const secrets = new Set(Array.from({ length: 50 }, () => generateTotpSecret()));
    expect(secrets.size).toBe(50);
    for (const s of secrets) {
      expect(s).toMatch(/^[A-Z2-7]{32}$/);
      expect(base32Decode(s)).toHaveLength(20);
    }
  });
  it("builds an otpauth URL authenticator apps understand", () => {
    const url = otpauthUrl({ issuer: "AI Switch", account: "robin@ai-switch", secret: "JBSWY3DPEHPK3PXP" });
    expect(url).toBe("otpauth://totp/AI%20Switch:robin%40ai-switch?secret=JBSWY3DPEHPK3PXP&issuer=AI%20Switch&algorithm=SHA1&digits=6&period=30");
    const u = new URL(url);
    expect(u.protocol).toBe("otpauth:");
    expect(u.searchParams.get("secret")).toBe("JBSWY3DPEHPK3PXP");
  });
  it("escapes odd characters in the label", () => {
    expect(otpauthUrl({ issuer: "A&B", account: "x y/z", secret: "AAAA" })).toContain("A%26B:x%20y%2Fz");
  });
});
