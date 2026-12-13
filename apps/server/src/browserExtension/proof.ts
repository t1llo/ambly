// oxlint-disable effecttsgo/node-builtin-import -- HMAC and constant-time compare have no Effect equivalent.
import * as NodeCrypto from "node:crypto";

export type ProofLabel = "extension" | "server";

/** The port binds the proof to one server, so a squatter on another port cannot relay it. */
export const proof = (secret: Uint8Array, label: ProofLabel, port: number, nonce: string): string =>
  NodeCrypto.createHmac("sha256", secret).update(`${label}:${port}:${nonce}`).digest("base64url");

export const constantTimeEqual = (expected: string, candidate: string): boolean => {
  const a = Buffer.from(expected);
  const b = Buffer.from(candidate);
  return a.length === b.length && NodeCrypto.timingSafeEqual(a, b);
};

export const verifyProof = (
  secret: Uint8Array,
  label: ProofLabel,
  port: number,
  nonce: string,
  candidate: string,
): boolean => constantTimeEqual(proof(secret, label, port, nonce), candidate);
