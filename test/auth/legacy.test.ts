import { describe, expect, it } from "vitest";
import { bearerFrom, FailureLimiter, tokenMatches } from "../../src/auth/legacy.js";

describe("auth helpers", () => {
  it("parses bearer headers", () => {
    expect(bearerFrom("Bearer abc123")).toBe("abc123");
    expect(bearerFrom("bearer abc123")).toBe("abc123");
    expect(bearerFrom("Basic abc123")).toBeNull();
    expect(bearerFrom("Bearer")).toBeNull();
    expect(bearerFrom("Bearer a b")).toBeNull();
    expect(bearerFrom(undefined)).toBeNull();
  });

  it("compares tokens, including different lengths", () => {
    expect(tokenMatches("secret-token-0123456", "secret-token-0123456")).toBe(true);
    expect(tokenMatches("secret-token-0123457", "secret-token-0123456")).toBe(false);
    expect(tokenMatches("short", "secret-token-0123456")).toBe(false);
    expect(tokenMatches("", "secret-token-0123456")).toBe(false);
  });

  it("blocks after too many failures and recovers after the window", () => {
    let now = 0;
    const l = new FailureLimiter(3, 1000, () => now);
    for (let i = 0; i < 3; i++) {
      expect(l.blocked("ip")).toBe(false);
      l.fail("ip");
    }
    expect(l.blocked("ip")).toBe(true);
    expect(l.blocked("other")).toBe(false);
    now = 1001;
    expect(l.blocked("ip")).toBe(false);
  });

  it("reset clears the failures", () => {
    const l = new FailureLimiter(1, 1000);
    l.fail("ip");
    expect(l.blocked("ip")).toBe(true);
    l.reset("ip");
    expect(l.blocked("ip")).toBe(false);
  });
});
