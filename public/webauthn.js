// WebAuthn glue: the server speaks the JSON form of the options, the browser wants ArrayBuffers. No library needed.
const toB64u = (buf) => {
  let s = "";
  for (const x of new Uint8Array(buf)) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64u = (str) => {
  const b64 = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
};

export const passkeysSupported = () => typeof window.PublicKeyCredential === "function" && !!navigator.credentials;

const withIds = (list) => (list ?? []).map((c) => ({ ...c, id: fromB64u(c.id) }));

function friendly(e) {
  if (e && e.name === "NotAllowedError") return new Error("the passkey prompt was cancelled or timed out");
  if (e && e.name === "InvalidStateError") return new Error("this device already has a passkey for this account");
  if (e && e.name === "SecurityError") return new Error("passkeys need the https address the site was set up with");
  return e instanceof Error ? e : new Error("the passkey could not be used");
}

/** `options` is PublicKeyCredentialCreationOptionsJSON; returns a RegistrationResponseJSON. */
export async function createPasskey(options) {
  let cred;
  try {
    cred = await navigator.credentials.create({
      publicKey: { ...options, challenge: fromB64u(options.challenge), user: { ...options.user, id: fromB64u(options.user.id) }, excludeCredentials: withIds(options.excludeCredentials) },
    });
  } catch (e) {
    throw friendly(e);
  }
  if (!cred) throw new Error("no passkey was created");
  const r = cred.response;
  const response = { clientDataJSON: toB64u(r.clientDataJSON), attestationObject: toB64u(r.attestationObject), transports: r.getTransports?.() ?? [] };
  if (r.getAuthenticatorData) response.authenticatorData = toB64u(r.getAuthenticatorData());
  if (r.getPublicKeyAlgorithm) response.publicKeyAlgorithm = r.getPublicKeyAlgorithm();
  const pub = r.getPublicKey?.();
  if (pub) response.publicKey = toB64u(pub);
  return { id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment ?? undefined, clientExtensionResults: cred.getClientExtensionResults(), response };
}

/** `options` is PublicKeyCredentialRequestOptionsJSON; returns an AuthenticationResponseJSON. */
export async function getPasskey(options) {
  let cred;
  try {
    cred = await navigator.credentials.get({ publicKey: { ...options, challenge: fromB64u(options.challenge), allowCredentials: withIds(options.allowCredentials) } });
  } catch (e) {
    throw friendly(e);
  }
  if (!cred) throw new Error("no passkey was used");
  const r = cred.response;
  return {
    id: cred.id, rawId: toB64u(cred.rawId), type: cred.type, authenticatorAttachment: cred.authenticatorAttachment ?? undefined, clientExtensionResults: cred.getClientExtensionResults(),
    response: { clientDataJSON: toB64u(r.clientDataJSON), authenticatorData: toB64u(r.authenticatorData), signature: toB64u(r.signature), userHandle: r.userHandle ? toB64u(r.userHandle) : undefined },
  };
}
