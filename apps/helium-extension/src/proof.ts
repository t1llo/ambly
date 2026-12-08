export type ProofLabel = "extension" | "server";

export const encodeBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

/** The pairing code is the 32-byte secret as unpadded base64url (43 characters). */
export const decodePairingCode = (code: string): Uint8Array | undefined => {
  const trimmed = code.trim();
  if (!/^[A-Za-z0-9_-]{43}$/.test(trimmed)) return undefined;
  const binary = atob(trimmed.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

export const randomNonce = (): string =>
  encodeBase64Url(crypto.getRandomValues(new Uint8Array(32)));

/** Must match apps/server/src/browserExtension/proof.ts: HMAC-SHA256 over `label:port:nonce`. */
export const proof = async (
  secret: Uint8Array,
  label: ProofLabel,
  port: number,
  nonce: string,
): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new Uint8Array(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${label}:${port}:${nonce}`),
  );
  return encodeBase64Url(new Uint8Array(mac));
};
