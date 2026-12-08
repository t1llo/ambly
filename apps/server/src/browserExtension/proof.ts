// @effect-diagnostics nodeBuiltinImport:off - HMAC and constant-time compare have no Effect equivalent.
import * as NodeCrypto from "node:crypto";

export type ProofLabel = "extension" | "server";

export const proof = (secret: Uint8Array, label: ProofLabel, nonce: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(`${label}:${nonce}`).digest("base64url");

export const constantTimeEqual = (expected: string, candidate: string): boolean => {
  const a = Buffer.from(expected);
  const b = Buffer.from(candidate);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

export const verifyProof = (
  secret: Uint8Array,
  label: ProofLabel,
  nonce: string,
  candidate: string,
): boolean => constantTimeEqual(proof(secret, label, nonce), candidate);
