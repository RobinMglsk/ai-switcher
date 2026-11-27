// Smoke test for a running ai-switch MCP endpoint.
// Usage: AI_SWITCH_URL=http://host:8765/mcp AI_SWITCH_TOKEN=... node scripts/mcp-smoke.mjs
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL(process.env.AI_SWITCH_URL ?? "http://127.0.0.1:8765/mcp");
const token = process.env.AI_SWITCH_TOKEN ?? "";
const client = new Client({ name: "smoke", version: "1" });
await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization: `Bearer ${token}` } } }));

console.log("tools:", (await client.listTools()).tools.map((t) => t.name).join(", "));
const status = await client.callTool({ name: "get_status", arguments: {} });
console.log(status.content[0].text);
const logs = await client.callTool({ name: "get_logs", arguments: { name: "comfy", tail: 3 } });
console.log("logs:", logs.content[0].text.trim().split("\n").slice(-3).join(" | ").slice(0, 300));
const bad = await client.callTool({ name: "stop_container", arguments: { name: "postgres" } });
console.log("unmanaged container rejected:", bad.isError === true);
await client.close();
