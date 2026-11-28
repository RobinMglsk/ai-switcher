import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import { ServiceManager } from "../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "./helpers.js";

const HAS_OPENSSL = spawnSync("openssl", ["version"]).status === 0;
const SCRIPT = join(import.meta.dirname, "..", "scripts", "make-ca.sh");
const HOST = "ai-switch.home.arpa";

let dir: string;
let ca: Buffer;
let server: ReturnType<typeof buildApp>;
let port: number;

const get = (path: string, opts: { host?: string; servername?: string; ca?: Buffer | null } = {}) =>
  new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = https.get(
      { host: "127.0.0.1", port, path, servername: opts.servername ?? HOST, headers: { host: `${opts.host ?? HOST}:${port}` }, ...(opts.ca === null ? {} : { ca: opts.ca ?? ca }) },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
  });

describe.skipIf(!HAS_OPENSSL)("TLS", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "aisw-tls-"));
    execFileSync("bash", [SCRIPT, "--host", HOST, "--ip", "192.0.2.10", "--out", join(dir, "tls"), "--ca-dir", join(dir, "ca")], { stdio: "pipe" });
    ca = readFileSync(join(dir, "tls", "ca.crt"));
    const manager = new ServiceManager(testConfig, new FakeDocker(), fakeSystem, { probe: async () => true, sleep: async () => {} });
    server = buildApp({
      manager, token: "legacy-token-1234567890", publicDir: "public",
      tls: { key: readFileSync(join(dir, "tls", "server.key")), cert: readFileSync(join(dir, "tls", "server.crt")) },
      allowedHosts: [HOST, "localhost", "127.0.0.1"],
    });
    await server.listen({ port: 0, host: "127.0.0.1" });
    port = (server.server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("serves https that verifies against the CA made by the script, with HSTS", async () => {
    const r = await get("/healthz");
    expect(r.status).toBe(200);
    expect(r.headers["strict-transport-security"]).toBe("max-age=15552000");
  });

  it("is not trusted without the CA, and not for another name", async () => {
    await expect(get("/healthz", { ca: null })).rejects.toThrow(/self.signed|unable to (get|verify)|issuer/i);
    await expect(get("/healthz", { servername: "other.home.arpa" })).rejects.toThrow(/altnames|Hostname\/IP/i);
  });

  it("covers the IP addresses it was made for", async () => {
    expect((await get("/healthz", { servername: "", host: "localhost" })).status).toBe(200); // verified as 127.0.0.1
    const text = execFileSync("openssl", ["x509", "-in", join(dir, "tls", "server.crt"), "-noout", "-text"], { encoding: "utf8" });
    expect(text).toContain("IP Address:192.0.2.10");
  });

  it("refuses an unknown Host header (DNS rebinding) but not the real names", async () => {
    const bad = await get("/healthz", { host: "evil.example" });
    expect([bad.status, JSON.parse(bad.body).error]).toEqual([421, "this host name is not served here"]);
    expect((await get("/healthz", { host: "localhost" })).status).toBe(200);
    expect((await get("/healthz", { host: "AI-Switch.Home.Arpa" })).status).toBe(200);
  });

  it("limits the CA to its own host name", () => {
    const text = execFileSync("openssl", ["x509", "-in", join(dir, "ca", "ca.crt"), "-noout", "-text"], { encoding: "utf8" });
    expect(text).toMatch(/Name Constraints: critical/);
    expect(text).toContain(`DNS:${HOST}`);
    expect(text).toMatch(/CA:TRUE, pathlen:0/);
    expect(text).toContain("IP:192.0.2.10/255.255.255.255"); // IP addresses are limited too, not only DNS names
    expect(text).not.toMatch(/IP:192\.0\.2\.99/);
  });

  it("renews under the same CA, so devices keep trusting it", () => {
    const before = readFileSync(join(dir, "ca", "ca.crt"));
    execFileSync("bash", [SCRIPT, "--host", HOST, "--out", join(dir, "tls2"), "--ca-dir", join(dir, "ca")], { stdio: "pipe" });
    expect(readFileSync(join(dir, "ca", "ca.crt")).equals(before)).toBe(true);
    execFileSync("openssl", ["verify", "-CAfile", join(dir, "ca", "ca.crt"), join(dir, "tls2", "server.crt")], { stdio: "pipe" });
  });

  it("refuses to certify an IP address the CA was not made for", () => {
    const r = spawnSync("bash", [SCRIPT, "--host", HOST, "--ip", "192.0.2.99", "--out", join(dir, "tls3"), "--ca-dir", join(dir, "ca")], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/does not permit/);
    expect(spawnSync("test", ["-e", join(dir, "tls3", "server.key")]).status).not.toBe(0); // nothing half-made is left behind
  });

  it("keeps the keys private", () => {
    for (const f of [join(dir, "tls", "server.key"), join(dir, "ca", "ca.key")]) {
      expect(execFileSync("stat", ["-c", "%a", f], { encoding: "utf8" }).trim()).toBe("600");
    }
  });

  it.each([["--host", "192.0.2.10"], ["--host", "Has Space"], ["--host", ""], ["--host", HOST, "--ip", "not-an-ip"], ["--host", HOST, "--days", "0"]])("rejects bad arguments %j", (...args) => {
    const r = spawnSync("bash", [SCRIPT, ...args, "--out", join(dir, "bad"), "--ca-dir", join(dir, "badca")], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
  });
});

describe("config for https", () => {
  const base = { containers: testConfig.containers, modes: testConfig.modes };
  const auth = (a: object) => parseConfig({ ...base, auth: a });
  it("needs an https origin for tls", () => {
    expect(() => auth({ origin: "http://localhost:8765", tls: { cert: "/data/tls/server.crt", key: "/data/tls/server.key" } })).toThrow(/tls needs an https origin/);
    expect(auth({ origin: `https://${HOST}:8765`, tls: { cert: "/data/tls/server.crt", key: "/data/tls/server.key" } }).auth?.tls?.cert).toBe("/data/tls/server.crt");
  });
  it("wants absolute paths and lower-cases allowed hosts", () => {
    expect(() => auth({ origin: `https://${HOST}`, tls: { cert: "server.crt", key: "/k" } })).toThrow();
    expect(auth({ origin: `https://${HOST}`, allowedHosts: ["Box.Home.Arpa"] }).auth?.allowedHosts).toEqual(["box.home.arpa"]);
  });
});
