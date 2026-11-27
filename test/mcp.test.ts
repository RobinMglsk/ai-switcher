import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { ServiceManager } from "../src/service.js";
import { FakeDocker, fakeSystem, testConfig } from "./helpers.js";

const TOKEN = "test-token-1234567890";
let app: ReturnType<typeof buildApp>;
let docker: FakeDocker;
let url: URL;

async function connect(token = TOKEN): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }),
  );
  return client;
}

const firstText = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text;

beforeAll(async () => {
  docker = new FakeDocker();
  const manager = new ServiceManager(testConfig, docker, fakeSystem, { probe: async () => true, sleep: async () => {} });
  app = buildApp({ manager, token: TOKEN, publicDir: "public" });
  await app.listen({ port: 0, host: "127.0.0.1" });
  url = new URL(`http://127.0.0.1:${(app.server.address() as AddressInfo).port}/mcp`);
});

afterAll(async () => {
  await app.close();
});

describe("MCP server", () => {
  it("lists the tools", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["get_logs", "get_status", "restart_container", "start_container", "stop_container", "switch_mode"]);
    await client.close();
  });

  it("get_status returns a compact summary", async () => {
    const client = await connect();
    const j = JSON.parse(firstText(await client.callTool({ name: "get_status", arguments: {} })));
    expect(j.mode).toBe("comfy");
    expect(j.containers[0]).toMatchObject({ name: "comfy", state: "running", ready: true });
    expect(j.memory_gib.gpu_vram_total).toBe(96);
    await client.close();
  });

  it("switch_mode switches and waits for readiness", async () => {
    const client = await connect();
    const j = JSON.parse(firstText(await client.callTool({ name: "switch_mode", arguments: { mode: "llama" } })));
    expect(j).toMatchObject({ switched: "llama", mode: "llama", timed_out: false });
    await client.close();
  });

  it("rejects invalid arguments (mode not in the config)", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "switch_mode", arguments: { mode: "rm -rf" } });
    expect(r.isError).toBe(true);
    await client.close();
  });

  it("start/stop only accept configured container names", async () => {
    const client = await connect();
    const bad = await client.callTool({ name: "stop_container", arguments: { name: "postgres" } });
    expect(bad.isError).toBe(true);
    expect(docker.calls).not.toContain("stop:postgres");
    const ok = await client.callTool({ name: "stop_container", arguments: { name: "llama" } });
    expect(ok.isError).toBeFalsy();
    await client.close();
  });

  it("get_logs returns log text", async () => {
    const client = await connect();
    expect(firstText(await client.callTool({ name: "get_logs", arguments: { name: "comfy", tail: 3 } }))).toContain("log line for comfy");
    await client.close();
  });

  it("refuses a connection with the wrong token", async () => {
    await expect(connect("wrong-token-wrong-token")).rejects.toThrow();
  });

  it("answers GET /mcp with 405", async () => {
    const r = await app.inject({ method: "GET", url: "/mcp", headers: { authorization: `Bearer ${TOKEN}` } });
    expect(r.statusCode).toBe(405);
  });
});
