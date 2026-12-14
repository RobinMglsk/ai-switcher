import { describe, expect, it, vi } from "vitest";
import { allowedHostsFor, parseConfig } from "../src/config.js";
import { testConfig } from "./helpers.js";

describe("config", () => {
  it("accepts a valid config", () => {
    expect(parseConfig(testConfig).containers).toHaveLength(3);
  });

  it("rejects a mode that references an unknown container", () => {
    const bad = { ...testConfig, modes: { x: { label: "X", start: ["nope"], stop: [] } } };
    expect(() => parseConfig(bad)).toThrow(/unknown container "nope"/);
  });

  it("rejects duplicate container names", () => {
    const bad = { ...testConfig, containers: [testConfig.containers[0], testConfig.containers[0]] };
    expect(() => parseConfig(bad)).toThrow(/duplicate/);
  });

  it("rejects container names that could break out of the Docker API path", () => {
    const bad = { ...testConfig, containers: [{ ...testConfig.containers[0]!, name: "../images" }], modes: {} };
    expect(() => parseConfig(bad)).toThrow();
  });

  it("rejects an empty container list", () => {
    expect(() => parseConfig({ containers: [], modes: {} })).toThrow();
  });

  describe("models block", () => {
    const models = {
      stores: [
        { id: "llama", label: "llama.cpp", dir: "/models", extensions: [".gguf"], service: "plain" },
        { id: "comfy", label: "ComfyUI", dir: "/comfy-models", extensions: [".safetensors"], folders: ["vae", "loras"] },
      ],
      presets: { file: "/config/models.ini", service: "llama", store: "llama" },
    };
    const withModels = (m: unknown) => ({ ...testConfig, models: m });

    it("accepts a valid models block and fills in the defaults", () => {
      const cfg = parseConfig(withModels(models));
      expect(cfg.models?.download).toEqual({ hosts: ["huggingface.co", "hf.co"], minFreeGiB: 20, tokenEnv: "HF_TOKEN" });
      expect(cfg.models?.presets).toMatchObject({ containerPrefix: "/models", keepBackups: 10 });
    });

    it("is optional", () => {
      expect(parseConfig(testConfig).models).toBeUndefined();
    });

    it.each([
      ["a store that references an unknown container", { ...models, stores: [{ ...models.stores[0]!, service: "ghost" }, models.stores[1]!] }, /unknown container "ghost"/],
      ["presets that reference an unknown container", { ...models, presets: { ...models.presets, service: "ghost" } }, /unknown container "ghost"/],
      ["presets that reference an unknown store", { ...models, presets: { ...models.presets, store: "nope" } }, /unknown store "nope"/],
      ["duplicate store ids", { ...models, stores: [models.stores[0]!, models.stores[0]!] }, /duplicate model store ids/],
      ["a relative store directory", { ...models, stores: [{ ...models.stores[0]!, dir: "models" }] }, /absolute/],
      ["a relative preset file", { ...models, presets: { ...models.presets, file: "models.ini" } }, /absolute/],
      ["an extension without a dot", { ...models, stores: [{ ...models.stores[0]!, extensions: ["gguf"] }] }, /extensions look like/],
      ["a folder name that could escape", { ...models, stores: [{ ...models.stores[1]!, folders: ["../etc"] }] }, /./],
      ["no stores", { ...models, stores: [] }, /./],
    ])("rejects %s", (_name, block, message) => {
      expect(() => parseConfig(withModels(block))).toThrow(message);
    });
  });

  describe("auth block", () => {
    it("is optional and defaults the data directory", () => {
      expect(parseConfig(testConfig).auth).toBeUndefined();
      expect(parseConfig({ ...testConfig, auth: {} }).auth).toEqual({
        dataDir: "/data", allowedHosts: [], issuer: "AI Switch", legacyToken: "auto", passkeys: true,
      });
      expect(parseConfig({ ...testConfig, auth: { dataDir: "/var/lib/ai-switch" } }).auth?.dataDir).toBe("/var/lib/ai-switch");
    });
    it("rejects a relative data directory", () => {
      expect(() => parseConfig({ ...testConfig, auth: { dataDir: "data" } })).toThrow(/absolute/);
    });
    it("normalises the origin and refuses anything that is not an http(s) origin", () => {
      expect(parseConfig({ ...testConfig, auth: { origin: "https://ai-switch.home.arpa:8765/" } }).auth?.origin).toBe("https://ai-switch.home.arpa:8765");
      expect(parseConfig({ ...testConfig, auth: { origin: "https://ai.test/some/path?x=1" } }).auth?.origin).toBe("https://ai.test");
      for (const bad of ["ai.test", "ftp://ai.test", "javascript:alert(1)", ""]) expect(() => parseConfig({ ...testConfig, auth: { origin: bad } }), bad).toThrow();
    });
    it("passkeys need a host name and https: an IP address, plain http and a foreign rpId are refused", () => {
      const origin = (o: string, extra: object = {}) => ({ ...testConfig, auth: { origin: o, ...extra } });
      expect(parseConfig(origin("https://ai-switch.home.arpa:8765")).auth?.origin).toBe("https://ai-switch.home.arpa:8765");
      expect(parseConfig(origin("http://localhost:8765")).auth?.origin).toBe("http://localhost:8765");
      expect(() => parseConfig(origin("https://192.0.2.10:8765"))).toThrow(/not an IP address/);
      expect(() => parseConfig(origin("https://[::1]:8765"))).toThrow(/not an IP address/);
      expect(() => parseConfig(origin("http://ai-switch.home.arpa:8765"))).toThrow(/https/);
      expect(() => parseConfig(origin("https://ai-switch.home.arpa", { rpId: "evil.example" }))).toThrow(/rpId/);
      expect(parseConfig(origin("https://ai.home.arpa", { rpId: "home.arpa" })).auth?.rpId).toBe("home.arpa");
      // an IP address or plain http is fine when passkeys are switched off
      expect(parseConfig(origin("https://192.0.2.10:8765", { passkeys: false })).auth?.passkeys).toBe(false);
      expect(parseConfig(origin("http://192.0.2.10:8765", { passkeys: false })).auth?.origin).toBe("http://192.0.2.10:8765");
    });
    it("bounds legacyToken and ignores the removed session and lockout keys", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(() => parseConfig({ ...testConfig, auth: { legacyToken: "maybe" } })).toThrow();
      const auth = parseConfig({ ...testConfig, auth: { session: { idleMinutes: 60 }, lockout: { maxFailures: 9 }, legacyToken: "off" } }).auth;
      expect(auth).toMatchObject({ legacyToken: "off" });
      expect(auth).not.toHaveProperty("session");
      expect(auth).not.toHaveProperty("lockout");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("no longer read"));
      warn.mockRestore();
    });
  });

  describe("allowedHostsFor", () => {
    const auth = (o: object) => parseConfig({ ...testConfig, auth: o }).auth;
    it("accepts every host without an origin", () => {
      expect(allowedHostsFor(undefined)).toBeUndefined();
      expect(allowedHostsFor(auth({}))).toBeUndefined();
    });
    it("is the origin's host, loopback and the extra names (lowercased)", () => {
      expect(allowedHostsFor(auth({ origin: "https://ai.home.arpa:8765", allowedHosts: ["Box.Lan"] }))).toEqual(["ai.home.arpa", "localhost", "127.0.0.1", "::1", "box.lan"]);
    });
    it("strips the brackets of an IPv6 origin", () => {
      expect(allowedHostsFor(auth({ origin: "http://[::1]:8765", passkeys: false }))?.[0]).toBe("::1");
    });
  });
});
