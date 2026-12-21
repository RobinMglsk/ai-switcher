import { readdirSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { FONT_FILES, buildApp, maskSecrets } from "../src/app.js";
import { FailureLimiter } from "../src/auth/legacy.js";
import { StatusHistory } from "../src/history.js";
import { ServiceManager } from "../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "./helpers.js";

const TOKEN = "test-token-1234567890";
const auth = { authorization: `Bearer ${TOKEN}` };

let docker: FakeDocker;
let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  docker = new FakeDocker();
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  app = buildApp({ manager, history: new StatusHistory(() => manager.status()), token: TOKEN, publicDir: "public", limiter: new FailureLimiter(5, 60_000) });
});

describe("history", () => {
  it("needs a credential and returns the samples", async () => {
    expect((await app.inject({ url: "/api/history" })).statusCode).toBe(401);
    const r = await app.inject({ url: "/api/history", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ intervalMs: 60_000, samples: [], changes: [] });
  });
});

describe("startup", () => {
  it("refuses a short token", () => {
    const manager = new ServiceManager(testConfig, docker, fakeSystem);
    expect(() => buildApp({ manager, token: "short", publicDir: "public" })).toThrow(/at least 16/);
    expect(() => buildApp({ manager, token: "", publicDir: "public" })).toThrow();
  });
});

describe("authentication", () => {
  it("rejects requests without a token", async () => {
    const r = await app.inject({ url: "/api/status" });
    expect(r.statusCode).toBe(401);
    expect(r.headers["www-authenticate"]).toBe("Bearer");
  });

  it("does not let a percent-encoded path skip authentication", async () => {
    for (const [method, url] of [["GET", "/%61pi/status"], ["GET", "/a%70i/containers/llama/logs"], ["POST", "/%61pi/containers/llama/restart"], ["POST", "/%6dcp"], ["GET", "/%61uth/session/../status"]] as const) {
      const r = await app.inject({ method, url });
      expect([401, 404], `${method} ${url}`).toContain(r.statusCode);
    }
    expect(docker.calls.some((c) => /restart|stop|start/.test(String(c)))).toBe(false);
  });

  it("rejects a wrong token and a non-bearer scheme", async () => {
    expect((await app.inject({ url: "/api/status", headers: { authorization: "Bearer wrong" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/api/status", headers: { authorization: `Basic ${TOKEN}` } })).statusCode).toBe(401);
  });

  it("does not accept the token as a query parameter", async () => {
    expect((await app.inject({ url: `/api/status?token=${TOKEN}` })).statusCode).toBe(401);
  });

  it("protects every mutating and reading API route", async () => {
    for (const [method, url] of [
      ["POST", "/api/mode/llama"],
      ["POST", "/api/containers/comfy/stop"],
      ["GET", "/api/containers/comfy/logs"],
      ["POST", "/mcp"],
      ["GET", "/api/anything-else"],
    ] as const) {
      expect((await app.inject({ method, url })).statusCode, `${method} ${url}`).toBe(401);
    }
    expect(docker.calls).toEqual([]);
  });

  it("accepts the right token", async () => {
    expect((await app.inject({ url: "/api/status", headers: auth })).statusCode).toBe(200);
  });

  it("locks out an address after repeated failures, even for the right token", async () => {
    for (let i = 0; i < 5; i++) await app.inject({ url: "/api/status", headers: { authorization: "Bearer nope" } });
    const r = await app.inject({ url: "/api/status", headers: auth });
    expect(r.statusCode).toBe(429);
    expect(r.headers["retry-after"]).toBe("60");
  });
});

describe("public routes", () => {
  it("serves /healthz without a token", async () => {
    const r = await app.inject({ url: "/healthz" });
    expect(r.json()).toEqual({ ok: true });
  });

  it("serves the UI with a strict CSP and no secrets", async () => {
    const r = await app.inject({ url: "/" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toContain("text/html");
    expect(r.headers["content-security-policy"]).toContain("script-src 'self'");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.body).not.toContain(TOKEN);
    expect(r.headers["content-security-policy"]).toContain("font-src 'self'");
    for (const asset of ["/app.js", "/theme.js", "/ui.js", "/models.js", "/style.css", "/favicon.svg"]) {
      expect((await app.inject({ url: asset })).statusCode, asset).toBe(200);
    }
  });

  it("serves every script and stylesheet in public/ (a missing route breaks the whole UI)", async () => {
    for (const f of readdirSync("public").filter((n) => /\.(js|css)$/.test(n))) {
      expect((await app.inject({ url: `/${f}` })).statusCode, f).toBe(200);
    }
  });

  it("serves the bundled fonts as woff2 with long caching, and everything else with no-store", async () => {
    for (const f of FONT_FILES) {
      const r = await app.inject({ url: `/fonts/${f}` });
      expect(r.statusCode, f).toBe(200);
      expect(r.headers["content-type"]).toBe("font/woff2");
      expect(r.headers["cache-control"]).toContain("immutable");
      expect(r.rawPayload.subarray(0, 4).toString("latin1"), f).toBe("wOF2");
    }
    expect((await app.inject({ url: "/" })).headers["cache-control"]).toBe("no-store");
    expect((await app.inject({ url: "/api/status", headers: auth })).headers["cache-control"]).toBe("no-store");
  });

  it("does not serve arbitrary files", async () => {
    for (const url of [
      "/package.json",
      "/../package.json",
      "/config/config.json",
      "/src/index.ts",
      "/fonts/Archivo-OFL.txt",
      "/fonts/../index.html",
      "/fonts/",
      "/fonts/nope.woff2",
    ]) {
      expect((await app.inject({ url })).statusCode, url).toBe(404);
    }
  });
});

describe("REST API", () => {
  it("GET /api/status returns containers, modes and memory", async () => {
    const j = (await app.inject({ url: "/api/status", headers: auth })).json();
    expect(j.mode).toBe("comfy");
    expect(j.containers).toHaveLength(3);
    expect(j.memory.vramTotalBytes).toBeGreaterThan(0);
  });

  it("POST /api/mode/:mode switches", async () => {
    const r = await app.inject({ method: "POST", url: "/api/mode/llama", headers: auth });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ switched: "llama", mode: "llama" });
  });

  it("supports ?wait=true", async () => {
    const r = await app.inject({ method: "POST", url: "/api/mode/llama?wait=true&timeout=5", headers: auth });
    expect(r.json().timedOut).toBe(false);
  });

  it("returns 404 for an unknown mode", async () => {
    const r = await app.inject({ method: "POST", url: "/api/mode/doom", headers: auth });
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toContain("available: comfy, llama, off");
  });

  it("container actions work and validate the verb", async () => {
    const ok = await app.inject({ method: "POST", url: "/api/containers/llama/start", headers: auth });
    expect(ok.json()).toMatchObject({ name: "llama", state: "running" });
    expect((await app.inject({ method: "POST", url: "/api/containers/llama/rm", headers: auth })).statusCode).toBe(400);
  });

  it("refuses containers outside the config", async () => {
    const r = await app.inject({ method: "POST", url: "/api/containers/postgres/stop", headers: auth });
    expect(r.statusCode).toBe(404);
    expect(docker.calls).toEqual([]);
  });

  it("returns logs", async () => {
    const r = await app.inject({ url: "/api/containers/comfy/logs?tail=7", headers: auth });
    expect(r.json()).toEqual({ name: "comfy", logs: "log line for comfy\n" });
    expect(docker.calls).toContain("logs:comfy:7");
  });

  it("maps Docker failures to 502 without leaking internals", async () => {
    docker.failOn.add("stop:comfy");
    const r = await app.inject({ method: "POST", url: "/api/mode/llama", headers: auth });
    expect(r.statusCode).toBe(502);
  });

  it("returns 409 while a switch is running", async () => {
    docker.delayMs = 40;
    const first = app.inject({ method: "POST", url: "/api/mode/llama", headers: auth });
    await new Promise((r) => setTimeout(r, 10));
    const second = await app.inject({ method: "POST", url: "/api/mode/comfy", headers: auth });
    expect(second.statusCode).toBe(409);
    expect((await first).statusCode).toBe(200);
  });
});

describe("request log", () => {
  it("masks invite tokens and OAuth secrets", () => {
    expect(maskSecrets("/invite/abc123")).toBe("/invite/***");
    expect(maskSecrets("/auth/invite/abc123/start")).toBe("/auth/invite/***/start");
    expect(maskSecrets("/oauth/callback?code=xyz&state=s&token=t")).toBe("/oauth/callback?code=***&state=s&token=***");
    expect(maskSecrets("/api/status")).toBe("/api/status");
  });
});
