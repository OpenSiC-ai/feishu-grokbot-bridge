/**
 * Feishu event-subscription crypto on WebCrypto (Workers-compatible).
 *
 * Open platform "receive events" samples:
 * - AES-256-CBC, key = SHA-256(encrypt_key), IV = first 16 bytes after base64 decode, PKCS7 via WebCrypto.
 * - signature = lowercase hex(SHA-256(timestamp + nonce + encrypt_key + raw request body)).
 *   The body is the original bytes, not a re-serialized object.
 * Known answer from the Feishu sample: base64 "P37w+VZImNgPEO1RBhJ6RtKl7n6zymIbEG1pReEzghk="
 * with encrypt key "test key" decrypts to "hello world".
 */

const textEncoder = new TextEncoder();

export class FeishuCryptoError extends Error {
  readonly code = "decrypt_failed";

  constructor() {
    super("decrypt_failed");
    this.name = "FeishuCryptoError";
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function importAesKey(encryptKey: string, usages: KeyUsage[]): Promise<CryptoKey> {
  const hash = await crypto.subtle.digest("SHA-256", textEncoder.encode(encryptKey));
  return crypto.subtle.importKey("raw", hash, { name: "AES-CBC" }, false, usages);
}

export async function decryptFeishuEncrypt(encryptKey: string, encryptB64: string): Promise<string> {
  try {
    if (!encryptB64) throw new Error("empty");
    const raw = base64ToBytes(encryptB64);
    if (raw.byteLength < 32 || (raw.byteLength - 16) % 16 !== 0) throw new Error("length");
    const key = await importAesKey(encryptKey, ["decrypt"]);
    const plain = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: raw.slice(0, 16) },
      key,
      raw.slice(16)
    );
    return new TextDecoder("utf-8", { fatal: true }).decode(plain);
  } catch (error) {
    if (error instanceof FeishuCryptoError) throw error;
    throw new FeishuCryptoError();
  }
}

/** Test helper. Production ingress only decrypts. */
export async function encryptFeishuPayload(encryptKey: string, plaintext: string): Promise<string> {
  const key = await importAesKey(encryptKey, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const cipher = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, textEncoder.encode(plaintext))
  );
  const out = new Uint8Array(iv.byteLength + cipher.byteLength);
  out.set(iv, 0);
  out.set(cipher, iv.byteLength);
  return bytesToBase64(out);
}

export async function feishuSignatureHex(
  timestamp: string,
  nonce: string,
  encryptKey: string,
  rawBody: string
): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(`${timestamp}${nonce}${encryptKey}${rawBody}`)
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualString(left: string, right: string): boolean {
  const aa = textEncoder.encode(left);
  const bb = textEncoder.encode(right);
  if (aa.length !== bb.length || aa.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i]! ^ bb[i]!;
  return diff === 0;
}
