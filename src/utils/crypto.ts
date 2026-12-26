// End-to-end encryption for the sync payload.
// AES-GCM-256 with a PBKDF2-SHA256 derived key. The password never
// leaves the device; only this envelope is uploaded to the backend.

const ENVELOPE_MARKER = 'BookmarkHubEncrypted';
const ITERATIONS = 210_000;

export interface EncryptedEnvelope {
  __type: typeof ENVELOPE_MARKER;
  version: 1;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt: string; // base64
  iv: string; // base64
  data: string; // base64 ciphertext
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deriveKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptPayload(plain: string, password: string): Promise<string> {
  if (!password) throw new Error('Encryption password is empty');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveKey(password, salt, ITERATIONS);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource },
    key,
    new TextEncoder().encode(plain),
  );
  const envelope: EncryptedEnvelope = {
    __type: ENVELOPE_MARKER,
    version: 1,
    kdf: 'PBKDF2-SHA256',
    iterations: ITERATIONS,
    salt: toBase64(salt),
    iv: toBase64(iv),
    data: toBase64(new Uint8Array(cipher)),
  };
  return JSON.stringify(envelope);
}

export function isEncryptedPayload(content: string): boolean {
  try {
    const parsed = JSON.parse(content);
    return parsed?.__type === ENVELOPE_MARKER;
  } catch {
    return false;
  }
}

export async function decryptPayload(content: string, password: string): Promise<string> {
  const envelope = JSON.parse(content) as EncryptedEnvelope;
  if (envelope.__type !== ENVELOPE_MARKER) return content;
  if (!password) throw new Error('Remote data is encrypted but no encryption password is set');
  const key = await deriveKey(password, fromBase64(envelope.salt), envelope.iterations);
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromBase64(envelope.iv) as BufferSource },
      key,
      fromBase64(envelope.data) as BufferSource,
    );
    return new TextDecoder().decode(plain);
  } catch {
    throw new Error('Failed to decrypt remote data: wrong encryption password or corrupted data');
  }
}
