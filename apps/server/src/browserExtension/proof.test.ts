import { assert, it } from "@effect/vitest";

import { proof, verifyProof } from "./proof.ts";

// Same vector is pinned in the extension's WebCrypto implementation.
const SECRET = new Uint8Array(32).fill(7);
const EXPECTED = "wjmv_PV1Qegq0KJYN6CHJODVkJb0VY0oD4L8pfJse0U";

it("computes the pinned HMAC vector and rejects wrong label, port or tampered proof", () => {
  assert.strictEqual(proof(SECRET, "extension", 3773, "n0"), EXPECTED);
  assert.isTrue(verifyProof(SECRET, "extension", 3773, "n0", EXPECTED));
  assert.isFalse(verifyProof(SECRET, "server", 3773, "n0", EXPECTED));
  assert.isFalse(verifyProof(SECRET, "extension", 3774, "n0", EXPECTED));
  const tampered = `${EXPECTED.slice(0, -1)}${EXPECTED.endsWith("A") ? "B" : "A"}`;
  assert.isFalse(verifyProof(SECRET, "extension", 3773, "n0", tampered));
});
