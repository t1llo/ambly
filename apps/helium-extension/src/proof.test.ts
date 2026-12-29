import { expect, it } from "vite-plus/test";

import { constantTimeEqual, decodePairingCode, encodeBase64Url, proof } from "./proof.ts";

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

it("enforces canonical 32-byte base64url encoding on decodePairingCode", () => {
  for (let byte = 0; byte < 256; byte++) {
    const bytes = new Uint8Array(32);
    bytes[31] = byte;
    const encoded = encodeBase64Url(bytes);
    expect(decodePairingCode(encoded)).toEqual(bytes);
  }
  const canonical = encodeBase64Url(SECRET);
  // Last character 'c' (index 28, bits 011100) has non-canonical siblings 'd' (29), 'e' (30), 'f' (31).
  const prefix = canonical.slice(0, 42);
  expect(decodePairingCode(`${prefix}c`)).toEqual(SECRET);
  expect(decodePairingCode(`${prefix}d`)).toBeUndefined();
  expect(decodePairingCode(`${prefix}e`)).toBeUndefined();
  expect(decodePairingCode(`${prefix}f`)).toBeUndefined();
  expect(decodePairingCode(`${canonical}=`)).toBeUndefined();
  expect(decodePairingCode(`${prefix}+`)).toBeUndefined();
  expect(decodePairingCode(`${prefix}/`)).toBeUndefined();
});

it("compares strings with constantTimeEqual", () => {
  expect(constantTimeEqual("", "")).toBe(true);
  expect(constantTimeEqual("abc123", "abc123")).toBe(true);
  expect(constantTimeEqual("abc123", "abc124")).toBe(false);
  expect(constantTimeEqual("abc123", "abc12")).toBe(false);
  expect(constantTimeEqual("abc12", "abc123")).toBe(false);
  expect(constantTimeEqual("héllo", "héllo")).toBe(true);
  expect(constantTimeEqual("héllo", "hello")).toBe(false);
});
