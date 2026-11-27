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
});
