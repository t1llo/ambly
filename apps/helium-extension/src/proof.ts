export type ProofLabel = "extension" | "server";

const textEncoder = new TextEncoder();

export const encodeBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

export const constantTimeEqual = (a: string, b: string): boolean => {
  const bytesA = textEncoder.encode(a);
  const bytesB = textEncoder.encode(b);
  let diff = bytesA.length ^ bytesB.length;
  const len = Math.max(bytesA.length, bytesB.length);
  for (let i = 0; i < len; i++) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
};

// 32 bytes = 256 bits = 42 * 6 + 4 bits, so the 2 unused trailing bits of char 43 must be 0.
const CANONICAL_32_BYTE_BASE64URL = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;

/** The pairing code is the 32-byte secret as canonical unpadded base64url (43 characters). */
export const decodePairingCode = (code: string): Uint8Array | undefined => {
  const trimmed = code.trim();
  if (!CANONICAL_32_BYTE_BASE64URL.test(trimmed)) return undefined;
  const binary = atob(trimmed.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return bytes.length === 32 ? bytes : undefined;
};

export const randomNonce = (): string =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));

export const importHmacKey = (secret: Uint8Array): Promise<CryptoKey> =>
  crypto.subtle.importKey("raw", new Uint8Array(secret), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);

/** Must match apps/server/src/browserExtension/proof.ts: HMAC-SHA256 over `label:port:nonce`. */
export const proof = async (
  secretOrKey: Uint8Array | CryptoKey,
  label: ProofLabel,
  port: number,
  nonce: string,
): Promise<string> => {
  const key = secretOrKey instanceof Uint8Array ? await importHmacKey(secretOrKey) : secretOrKey;
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(`${label}:${port}:${nonce}`),
  );
  return encodeBase64Url(new Uint8Array(mac));
};
