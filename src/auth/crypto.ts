import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { AppError } from "../service.js";

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");
export const sha256Hex = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

/** Keyed hash for low-entropy-but-single-use values (recovery codes): useless without the master key. */
export const hmacHex = (key: Buffer, value: string): string => createHmac("sha256", key).update(value).digest("hex");

/** Constant-time string comparison (both sides are hashed first, so length does not leak). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

// ---- password hashing (scrypt, built in: no native dependency) ----

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}
export const DEFAULT_SCRYPT: ScryptParams = { N: 2 ** 17, r: 8, p: 1 };
const KEYLEN = 32;
const MAX_MEM = 256 * 1024 * 1024;
const MAX_PASSWORD_LENGTH = 256;

/** At most N hashes at once, so a flood of logins cannot exhaust the box's memory. */
class Semaphore {
  private waiting: Array<() => void> = [];
  private active = 0;
  constructor(private readonly max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> {
    // each waiting hash is a sign-in somebody is waiting on: past a handful it is a flood, not a household
    if (this.active >= this.max && this.waiting.length >= MAX_WAITING_HASHES) throw new AppError("too many sign-in attempts at once, try again in a moment", 429);
    if (this.active >= this.max) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}
const MAX_WAITING_HASHES = 20;
const hashSlots = new Semaphore(2);

const derive = (password: string, salt: Buffer, { N, r, p }: ScryptParams): Promise<Buffer> =>
  hashSlots.run(
    () =>
      new Promise<Buffer>((resolve, reject) => {
        const opts: ScryptOptions = { N, r, p, maxmem: MAX_MEM };
        scrypt(password.normalize("NFKC"), salt, KEYLEN, opts, (err, key) => (err ? reject(err) : resolve(key)));
      }),
  );

export async function hashPassword(password: string, params: ScryptParams = DEFAULT_SCRYPT): Promise<string> {
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) throw new Error("password length out of range");
  const salt = randomBytes(16);
  const key = await derive(password, salt, params);
  return ["scrypt", params.N, params.r, params.p, salt.toString("base64url"), key.toString("base64url")].join("$");
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  const [scheme, n, r, p, salt, hash] = stored.split("$");
  if (scheme !== "scrypt" || !n || !r || !p || !salt || !hash) return false;
  const params = { N: Number(n), r: Number(r), p: Number(p) };
  if (![params.N, params.r, params.p].every(Number.isInteger) || params.N > 2 ** 20) return false;
  const expected = Buffer.from(hash, "base64url");
  const actual = await derive(password, Buffer.from(salt, "base64url"), params);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const dummies = new Map<string, Promise<string>>();
/**
 * Spends the time of a real verification, so an unknown user cannot be told apart from a wrong password by timing.
 * The dummy hash uses the same cost parameters as real ones, so it is cached per parameter set.
 */
export async function dummyVerify(password: string, params: ScryptParams = DEFAULT_SCRYPT): Promise<void> {
  const key = `${params.N}:${params.r}:${params.p}`;
  let dummy = dummies.get(key);
  if (!dummy) {
    dummy = hashPassword("never-matches-" + randomToken(8), params);
    dummies.set(key, dummy);
  }
  await verifyPassword(password, await dummy);
}

// ---- encryption at rest for TOTP secrets (AES-256-GCM) ----

export function encrypt(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function decrypt(blob: string, key: Buffer): string {
  const [v, iv, tag, ct] = blob.split(".");
  if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("unsupported ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

/** The master key lives next to the database and is created on first use (mode 0600). Losing it makes stored TOTP secrets unreadable. */
export function loadOrCreateMasterKey(path: string, holdsSecrets: () => boolean = () => false): Buffer {
  if (existsSync(path)) {
    const key = Buffer.from(readFileSync(path, "utf8").trim(), "base64url");
    if (key.length !== 32) throw new Error(`${path} does not hold a 32 byte key`);
    return key;
  }
  // a database restored without its key must not get a fresh one: every one-time-code secret in it would be unreadable
  if (holdsSecrets()) throw new Error(`${path} is missing, but the database holds encrypted one-time-code secrets. Put the original secret.key back (it is backed up together with auth.db).`);
  mkdirSync(dirname(path), { recursive: true });
  const key = randomBytes(32);
  writeFileSync(path, key.toString("base64url") + "\n", { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
  return key;
}
