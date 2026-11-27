import { readFileSync } from "node:fs";
import { z } from "zod";

const containerSchema = z.object({
  name: z.string().min(1).regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/, "invalid container name"),
  label: z.string().min(1),
  description: z.string().default(""),
  url: z.string().url().optional(),
  healthUrl: z.string().url().optional(),
});

const modeSchema = z.object({
  label: z.string().min(1),
  start: z.array(z.string()),
  stop: z.array(z.string()),
});

export const configSchema = z
  .object({
    containers: z.array(containerSchema).min(1),
    modes: z.record(z.string().regex(/^[a-z0-9_-]+$/), modeSchema),
  })
  .superRefine((cfg, ctx) => {
    const names = new Set(cfg.containers.map((c) => c.name));
    if (names.size !== cfg.containers.length) {
      ctx.addIssue({ code: "custom", message: "duplicate container names" });
    }
    for (const [mode, def] of Object.entries(cfg.modes)) {
      for (const n of [...def.start, ...def.stop]) {
        if (!names.has(n)) {
          ctx.addIssue({ code: "custom", message: `mode "${mode}" references unknown container "${n}"` });
        }
      }
    }
  });

export type Config = z.infer<typeof configSchema>;
export type ContainerConfig = Config["containers"][number];

export class ConfigError extends Error {}

export function parseConfig(raw: unknown): Config {
  const result = configSchema.safeParse(raw);
  if (result.success) return result.data;
  const lines = result.error.issues.map((i) => `  - ${i.path.length ? `${i.path.join(".")}: ` : ""}${i.message}`);
  throw new ConfigError(`invalid config:\n${lines.join("\n")}`);
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}
