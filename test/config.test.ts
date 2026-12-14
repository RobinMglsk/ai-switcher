import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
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

    it("accepts a download notify block and rejects bad variable names", () => {
      const ok = parseConfig(withModels({ ...models, download: { notify: { label: "box", urlEnv: "MY_HOOK" } } }));
      expect(ok.models?.download.notify).toEqual({ label: "box", urlEnv: "MY_HOOK", authEnv: "DOWNLOAD_WEBHOOK_AUTH" });
      expect(() => parseConfig(withModels({ ...models, download: { notify: { urlEnv: "bad name" } } }))).toThrow();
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
        session: { idleMinutes: 480, absoluteDays: 7, stepUpMinutes: 10 },
        lockout: { maxFailures: 5, baseSeconds: 30, maxMinutes: 15 },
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
    it("bounds the session and lockout policy", () => {
      for (const auth of [{ session: { idleMinutes: 1 } }, { session: { absoluteDays: 365 } }, { lockout: { maxFailures: 1 } }, { lockout: { maxFailures: 500 } }, { legacyToken: "maybe" }]) {
        expect(() => parseConfig({ ...testConfig, auth }), JSON.stringify(auth)).toThrow();
      }
      expect(parseConfig({ ...testConfig, auth: { session: { idleMinutes: 60 }, legacyToken: "off" } }).auth).toMatchObject({ session: { idleMinutes: 60, absoluteDays: 7, stepUpMinutes: 10 }, legacyToken: "off" });
    });
  });
});
