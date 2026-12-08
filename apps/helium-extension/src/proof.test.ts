import { expect, it } from "vite-plus/test";

import { decodePairingCode, encodeBase64Url, proof } from "./proof.ts";

// Same vector as apps/server/src/browserExtension/proof.test.ts.
const SECRET = new Uint8Array(32).fill(7);

it("computes the server's pinned proof vector and round-trips a pairing code", async () => {
  expect(await proof(SECRET, "extension", 3773, "n0")).toBe(
    "wjmv_PV1Qegq0KJYN6CHJODVkJb0VY0oD4L8pfJse0U",
  );
  const code = encodeBase64Url(SECRET);
  expect(code).toHaveLength(43);
  expect(decodePairingCode(` ${code} `)).toEqual(SECRET);
  expect(decodePairingCode(code.slice(1))).toBeUndefined();
});
