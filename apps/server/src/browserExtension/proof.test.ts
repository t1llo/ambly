import { assert, it } from "@effect/vitest";

import { proof, verifyProof } from "./proof.ts";

// Same vector is pinned in the extension's WebCrypto implementation.
const SECRET = new Uint8Array(32).fill(7);
const EXPECTED = "zlDaR4GbQYuxDJJocA7-U7hdnNlRf1k9jbRHo93Jl1k";

it("computes the pinned HMAC vector and rejects wrong label or tampered proof", () => {
  assert.strictEqual(proof(SECRET, "extension", "n0"), EXPECTED);
  assert.isTrue(verifyProof(SECRET, "extension", "n0", EXPECTED));
  assert.isFalse(verifyProof(SECRET, "server", "n0", EXPECTED));
  const tampered = `${EXPECTED.slice(0, -1)}${EXPECTED.endsWith("A") ? "B" : "A"}`;
  assert.isFalse(verifyProof(SECRET, "extension", "n0", tampered));
});
