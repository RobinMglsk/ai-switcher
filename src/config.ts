import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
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

const absolute = z.string().min(1).refine((p) => isAbsolute(p), "must be an absolute path");

const storeSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]+$/, "invalid store id"),
  label: z.string().min(1),
  /** Directory as seen inside the ai-switch container */
  dir: absolute,
  /** File extensions that count as models (and that may be downloaded into this store) */
  extensions: z.array(z.string().regex(/^\.[a-z0-9]+$/, "extensions look like .gguf")).min(1),
  /** If set, files live in one of these top-level folders (ComfyUI model types) */
  folders: z.array(z.string().regex(/^[A-Za-z0-9._-]+$/)).optional(),
  /** Container that uses this store, shown next to the models */
  service: z.string().optional(),
});

const presetsSchema = z.object({
  /** The llama.cpp preset file (models.ini), writable by ai-switch. Edited in place so a single-file bind mount keeps working */
  file: absolute,
  /** Container restarted when the user asks to apply changes */
  service: z.string(),
  /** Store whose files the presets point to */
  store: z.string(),
  /** Where that store is mounted inside the llama container; preset paths must start with it */
  containerPrefix: z.string().default("/models"),
  backupDir: absolute.optional(),
  /** Benchmark results (JSON). Defaults to bench.json next to the backup folder */
  benchFile: absolute.optional(),
  keepBackups: z.number().int().min(1).max(100).default(10),
});

const modelsSchema = z.object({
  stores: z.array(storeSchema).min(1),
  presets: presetsSchema.optional(),
  download: z
    .object({
      hosts: z.array(z.string().min(1)).min(1).default(["huggingface.co", "hf.co"]),
      minFreeGiB: z.number().min(0).default(20),
      /** Name of the environment variable that holds an optional Hugging Face token (gated repos) */
      tokenEnv: z.string().default("HF_TOKEN"),
      /** Initial limit for all downloads together, in MiB/s (changeable in the UI, which is then remembered) */
      speedLimitMiBps: z.number().positive().optional(),
      /** Where the limit chosen in the UI is kept. Defaults to downloads.json next to the backup folder */
      stateFile: absolute.optional(),
      /** Webhook told when a download finishes or fails. The URL itself is a secret, so it is read from the environment, not from this file */
      notify: z
        .object({
          urlEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("DOWNLOAD_WEBHOOK_URL"),
          /** Environment variable with an optional Authorization header value (for example "Bearer ...") */
          authEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).default("DOWNLOAD_WEBHOOK_AUTH"),
          /** Shown in the message, for several servers sharing one channel */
          label: z.string().max(40).optional(),
        })
        .optional(),
    })
    .default({ hosts: ["huggingface.co", "hf.co"], minFreeGiB: 20, tokenEnv: "HF_TOKEN" }),
});

const authSchema = z.object({
  /** Where the accounts database and the master key live (a persistent volume) */
  dataDir: absolute.default("/data"),
  /** The public origin people use, for example https://ai-switch.home.arpa:8765. Used for enrollment links, the cross-site check and Secure cookies */
  origin: z
    .string()
    .url()
    .transform((o) => new URL(o).origin)
    .refine((o) => o.startsWith("https://") || o.startsWith("http://"), "must be an http(s) origin")
    .optional(),
  /** Shown in authenticator apps next to the account name */
  issuer: z.string().min(1).max(40).default("AI Switch"),
  /** Passkeys need an origin with a host name (not an IP address) and https, or localhost. Set false to use only password and code */
  passkeys: z.boolean().default(true),
  /** The host name passkeys are bound to. Defaults to the host of the origin; changing it later invalidates every passkey */
  rpId: z.string().min(1).max(253).optional(),
  session: z
    .object({
      idleMinutes: z.number().int().min(5).max(24 * 60).default(8 * 60),
      absoluteDays: z.number().int().min(1).max(90).default(7),
      stepUpMinutes: z.number().int().min(1).max(60).default(10),
    })
    .default({ idleMinutes: 8 * 60, absoluteDays: 7, stepUpMinutes: 10 }),
  lockout: z
    .object({
      maxFailures: z.number().int().min(3).max(20).default(5),
      baseSeconds: z.number().int().min(5).max(3600).default(30),
      maxMinutes: z.number().int().min(1).max(24 * 60).default(15),
    })
    .default({ maxFailures: 5, baseSeconds: 30, maxMinutes: 15 }),
  /** auto: the shared token stops working once the first administrator has enrolled. on / off: keep it / never allow it */
  legacyToken: z.enum(["auto", "on", "off"]).default("auto"),
  /** Serve https with this certificate and key (made by scripts/make-ca.sh). Without it the service speaks plain http */
  tls: z.object({ cert: absolute, key: absolute }).optional(),
  /** Host names the service answers to, besides the origin's own and localhost. Anything else gets 421: it blocks DNS rebinding */
  allowedHosts: z.array(z.string().min(1).max(253).transform((h) => h.toLowerCase())).max(20).default([]),
}).superRefine((a, ctx) => {
  if (a.tls && !a.origin?.startsWith("https://")) ctx.addIssue({ code: "custom", path: ["origin"], message: "tls needs an https origin" });
  if (!a.origin || !a.passkeys) return;
  const url = new URL(a.origin);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    ctx.addIssue({ code: "custom", path: ["origin"], message: "passkeys need a host name in the origin, not an IP address (set passkeys to false to use only password and code)" });
    return;
  }
  if (url.protocol !== "https:" && host !== "localhost") ctx.addIssue({ code: "custom", path: ["origin"], message: "passkeys need https (or localhost)" });
  const rp = a.rpId ?? host;
  if (host !== rp && !host.endsWith(`.${rp}`)) ctx.addIssue({ code: "custom", path: ["rpId"], message: `rpId "${rp}" must be the origin's host name or a parent domain of it` });
});

export const configSchema = z
  .object({
    containers: z.array(containerSchema).min(1),
    modes: z.record(z.string().regex(/^[a-z0-9_-]+$/), modeSchema),
    models: modelsSchema.optional(),
    /** Accounts, audit log and OAuth. Without it the service works as before, with only the shared token */
    auth: authSchema.optional(),
  })
  .superRefine((cfg, ctx) => {
    const names = new Set(cfg.containers.map((c) => c.name));
    if (names.size !== cfg.containers.length) {
      ctx.addIssue({ code: "custom", message: "duplicate container names" });
    }
    if (cfg.models) {
      const storeIds = new Set(cfg.models.stores.map((x) => x.id));
      if (storeIds.size !== cfg.models.stores.length) ctx.addIssue({ code: "custom", message: "duplicate model store ids" });
      for (const st of cfg.models.stores) {
        if (st.service && !names.has(st.service)) ctx.addIssue({ code: "custom", message: `store "${st.id}" references unknown container "${st.service}"` });
      }
      const pr = cfg.models.presets;
      if (pr) {
        if (!names.has(pr.service)) ctx.addIssue({ code: "custom", message: `presets reference unknown container "${pr.service}"` });
        if (!storeIds.has(pr.store)) ctx.addIssue({ code: "custom", message: `presets reference unknown store "${pr.store}"` });
      }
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
export type ModelsConfig = NonNullable<Config["models"]>;
export type StoreConfig = ModelsConfig["stores"][number];
export type AuthConfig = NonNullable<Config["auth"]>;
export type PresetsConfig = NonNullable<ModelsConfig["presets"]>;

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
