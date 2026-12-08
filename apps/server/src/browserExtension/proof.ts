// @effect-diagnostics nodeBuiltinImport:off - HMAC and constant-time compare have no Effect equivalent.
import * as NodeCrypto from "node:crypto";

export type ProofLabel = "extension" | "server";

export const proof = (secret: Uint8Array, label: ProofLabel, nonce: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(`${label}:${nonce}`).digest("base64url");

export const verifyProof = (
  secret: Uint8Array,
  label: ProofLabel,
  nonce: string,
  candidate: string,
): boolean => {
  const expected = Buffer.from(proof(secret, label, nonce));
  const actual = Buffer.from(candidate);
  return expected.length === actual.length && NodeCrypto.timingSafeEqual(expected, actual);
};
