/**
 * Optional protection, off by default: Face ID / Touch ID (a platform
 * authenticator, WebAuthn with user verification) before sends, unshields
 * and revealing the key, and a lock when the tab closes. The settings, the
 * credential's id and its public key are not secret; they live in
 * localStorage beside nothing else. An assertion counts only if it answers
 * this page's challenge, verified the user and is signed by that key.
 */
const SETTINGS = "b2-protection";
const SESSION = "b2-open";

export interface Protection {
  readonly requireUV: boolean;
  readonly lockOnClose: boolean;
  readonly credential?: { readonly id: string; readonly publicKey: string };
}

const b64u = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const random = (length: number) => crypto.getRandomValues(new Uint8Array(length));

export function protection(): Protection {
  try {
    const stored = JSON.parse(localStorage.getItem(SETTINGS) ?? "null") as Protection | null;
    return stored ?? { requireUV: false, lockOnClose: false };
  } catch {
    return { requireUV: false, lockOnClose: false };
  }
}

function save(next: Protection): void {
  if (!next.requireUV && !next.lockOnClose && !next.credential) localStorage.removeItem(SETTINGS);
  else localStorage.setItem(SETTINGS, JSON.stringify(next));
}

/** Whether this device has a platform authenticator that verifies its user. */
export async function available(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined" || !window.isSecureContext) return false;
  return PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable().catch(() => false);
}

async function register(): Promise<{ id: string; publicKey: string }> {
  const created = (await navigator.credentials.create({
    publicKey: {
      rp: { name: "B2 Privacy" },
      user: { id: random(16), name: "B2 wallet", displayName: "B2 wallet" },
      challenge: random(32),
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      authenticatorSelection: { authenticatorAttachment: "platform", userVerification: "required", residentKey: "discouraged" },
      attestation: "none",
      timeout: 60_000,
    },
  })) as PublicKeyCredential | null;
  const spki = (created?.response as AuthenticatorAttestationResponse | undefined)?.getPublicKey?.();
  if (!created || !spki) throw new Error("no credential");
  return { id: b64u(new Uint8Array(created.rawId)), publicKey: b64u(new Uint8Array(spki)) };
}

/** An ES256 signature from DER to the raw r‖s WebCrypto verifies. */
function derToRaw(der: Uint8Array): Uint8Array {
  const out = new Uint8Array(64);
  let at = 2;
  for (const offset of [0, 32]) {
    const length = der[at + 1]!;
    let value = der.subarray(at + 2, at + 2 + length);
    while (value.length > 32 && value[0] === 0) value = value.subarray(1);
    out.set(value, offset + 32 - value.length);
    at += 2 + length;
  }
  return out;
}

async function assert(credential: { id: string; publicKey: string }): Promise<boolean> {
  const challenge = random(32);
  let assertion: PublicKeyCredential | null;
  try {
    assertion = (await navigator.credentials.get({ publicKey: { challenge, allowCredentials: [{ type: "public-key", id: unb64u(credential.id) }], userVerification: "required", timeout: 60_000 } })) as PublicKeyCredential | null;
  } catch {
    return false;
  }
  if (!assertion) return false;
  const response = assertion.response as AuthenticatorAssertionResponse;
  const client = JSON.parse(new TextDecoder().decode(response.clientDataJSON)) as { type?: string; challenge?: string; origin?: string };
  if (client.type !== "webauthn.get" || client.challenge !== b64u(challenge) || client.origin !== location.origin) return false;
  const data = new Uint8Array(response.authenticatorData);
  const rpIdHash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(location.hostname)));
  if (data.length < 37 || rpIdHash.some((byte, index) => byte !== data[index]) || (data[32]! & 0x05) !== 0x05) return false;
  const clientHash = new Uint8Array(await crypto.subtle.digest("SHA-256", response.clientDataJSON));
  const signed = new Uint8Array(data.length + 32);
  signed.set(data);
  signed.set(clientHash, data.length);
  const key = await crypto.subtle.importKey("spki", unb64u(credential.publicKey) as BufferSource, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(new Uint8Array(response.signature)) as BufferSource, signed);
}

/** Face ID / Touch ID now: true when not required, or when the authenticator verified the user. */
export async function verifyUser(force = false): Promise<boolean> {
  const current = protection();
  if (!force && !current.requireUV) return true;
  if (!current.credential) return false;
  return assert(current.credential);
}

/** Always verifies when a passkey is registered for this wallet, whichever switches are on. */
export async function verifyIfRegistered(): Promise<boolean> {
  const current = protection();
  return current.credential ? assert(current.credential) : true;
}

/** Turns a setting on or off; turning one on registers this device's authenticator first if needed. */
export async function setProtection(change: { requireUV?: boolean; lockOnClose?: boolean }): Promise<Protection> {
  const current = protection();
  let credential = current.credential;
  if ((change.requireUV || change.lockOnClose) && !credential) credential = await register();
  // Turning one off asks for the same verification it would have asked for.
  if ((change.requireUV === false && current.requireUV) || (change.lockOnClose === false && current.lockOnClose)) {
    if (credential && !(await assert(credential))) throw new Error("not verified");
  }
  const next = { requireUV: change.requireUV ?? current.requireUV, lockOnClose: change.lockOnClose ?? current.lockOnClose, ...(credential ? { credential } : {}) };
  save(next);
  if (next.lockOnClose) markOpen();
  return next;
}

/** "Lock when I close the tab": open in this tab (sessionStorage outlives a reload, not the tab). */
export function markOpen(): void {
  sessionStorage.setItem(SESSION, "1");
}

export function lockedByClose(): boolean {
  return protection().lockOnClose && sessionStorage.getItem(SESSION) !== "1";
}

/** Sign out: the settings go with the wallet. */
export function forget(): void {
  localStorage.removeItem(SETTINGS);
  sessionStorage.removeItem(SESSION);
}
