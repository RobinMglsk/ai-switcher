import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";

/**
 * A software WebAuthn authenticator (ES256, "none" attestation) that builds real CBOR attestation objects and signed
 * assertions, so the real verification code runs against real bytes. Options let a test make it misbehave.
 */

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString("base64url");
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest();

// ---- the little CBOR we need: unsigned/negative ints, byte and text strings, maps ----
function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}
type Cbor = number | string | Buffer | Map<Cbor, Cbor>;
function cbor(v: Cbor): Buffer {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export interface VirtualOptions {
  /** Report no user verification (a PIN-less key): the server must refuse it */
  userVerified?: boolean;
  /** Flags a multi-device (synced) passkey */
  backedUp?: boolean;
  /** Authenticators that never count report 0; others increment */
  counts?: boolean;
}

export class VirtualAuthenticator {
  readonly credentialId = randomBytes(32);
  readonly handle: Buffer | null = null;
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject };
  counter = 0;
  userHandle: Buffer | null = null;

  constructor(private readonly opts: VirtualOptions = {}) {
    this.key = generateKeyPairSync("ec", { namedCurve: "P-256" });
  }

  private flags(attested: boolean): number {
    return 0x01 | (this.opts.userVerified === false ? 0 : 0x04) | (this.opts.backedUp ? 0x18 : 0) | (attested ? 0x40 : 0);
  }

  private authData(rpId: string, attested: boolean, counter: number): Buffer {
    const parts: Buffer[] = [sha256(rpId), Buffer.from([this.flags(attested)]), Buffer.from([(counter >>> 24) & 255, (counter >>> 16) & 255, (counter >>> 8) & 255, counter & 255])];
    if (attested) {
      const jwk = this.key.publicKey.export({ format: "jwk" });
      const cose = new Map<Cbor, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, "base64url")], [-3, Buffer.from(jwk.y!, "base64url")]]);
      parts.push(Buffer.alloc(16), Buffer.from([this.credentialId.length >> 8, this.credentialId.length & 255]), this.credentialId, cbor(cose));
    }
    return Buffer.concat(parts);
  }

  /** What navigator.credentials.create() would return for these options. */
  create(options: { challenge: string; rp: { id?: string }; user: { id: string } }, origin: string, over: { rpId?: string; origin?: string; challenge?: string } = {}) {
    this.userHandle = Buffer.from(options.user.id, "base64url");
    const rpId = over.rpId ?? options.rp.id!;
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.create", challenge: over.challenge ?? options.challenge, origin: over.origin ?? origin, crossOrigin: false }));
    if (this.opts.counts) this.counter = 0;
    const attestation = cbor(new Map<Cbor, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", this.authData(rpId, true, this.counter)]]));
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ["internal"] },
    };
  }

  /** What navigator.credentials.get() would return. */
  get(options: { challenge: string; rpId?: string }, origin: string, over: { rpId?: string; origin?: string; challenge?: string; counter?: number; userHandle?: Buffer | null; signWith?: KeyObject } = {}) {
    if (this.opts.counts) this.counter += 1;
    const counter = over.counter ?? this.counter;
    const rpId = over.rpId ?? options.rpId!;
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: over.challenge ?? options.challenge, origin: over.origin ?? origin, crossOrigin: false }));
    const authData = this.authData(rpId, false, counter);
    const signature = createSign("SHA256").update(Buffer.concat([authData, sha256(clientData)])).sign(over.signWith ?? this.key.privateKey);
    const handle = over.userHandle === undefined ? this.userHandle : over.userHandle;
    return {
      id: b64u(this.credentialId),
      rawId: b64u(this.credentialId),
      type: "public-key" as const,
      clientExtensionResults: {},
      response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature), ...(handle ? { userHandle: b64u(handle) } : {}) },
    };
  }

  /** A key that is not this authenticator's, for forging signatures. */
  static foreignKey(): KeyObject {
    return generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey;
  }
}
