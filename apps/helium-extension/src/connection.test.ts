import { expect, it } from "vite-plus/test";

import {
  BROWSER_EXTENSION_CLOSE,
  BROWSER_EXTENSION_PORT_RANGE,
  BROWSER_EXTENSION_ROUTE,
  HELIUM_EXTENSION_PUBLIC_KEY,
} from "../../../packages/contracts/src/browserExtension.ts";
import manifest from "../public/manifest.json" with { type: "json" };
import {
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  FIRST_PORT,
  LAST_PORT,
  ROUTE,
  handshake,
} from "./connection.ts";
import { proof } from "./proof.ts";

const SECRET = new Uint8Array(32).fill(7);
const PORT = 3775;

type Hello = { type: string; proof: string; nonce: string };

class FakeSocket {
  sent: Hello[] = [];
  closed = false;
  #resolveHello: (hello: Hello) => void = () => {};
  hello = new Promise<Hello>((resolve) => {
    this.#resolveHello = resolve;
  });
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send(data: string) {
    const message = JSON.parse(data);
    this.sent.push(message);
    this.#resolveHello(message);
  }
  close() {
    this.closed = true;
  }
  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

it("copies the contract constants the bundle cannot import", () => {
  expect(manifest.key).toBe(HELIUM_EXTENSION_PUBLIC_KEY);
  expect({ first: FIRST_PORT, last: LAST_PORT }).toEqual(BROWSER_EXTENSION_PORT_RANGE);
  expect(ROUTE).toBe(BROWSER_EXTENSION_ROUTE);
  expect([CLOSE_REPLACED, CLOSE_REVOKED]).toEqual([
    BROWSER_EXTENSION_CLOSE.replaced.code,
    BROWSER_EXTENSION_CLOSE.revoked.code,
  ]);
});

it("opens only after the server proves the same secret on the dialled port", async () => {
  const socket = new FakeSocket();
  const result = handshake(socket as unknown as WebSocket, PORT, SECRET);
  socket.receive({ type: "challenge", nonce: "server-nonce" });
  const hello = await socket.hello;
  expect(hello.type).toBe("hello");
  expect(hello.proof).toBe(await proof(SECRET, "extension", PORT, "server-nonce"));
  socket.receive({ type: "serverProof", proof: await proof(SECRET, "server", PORT, hello.nonce) });
  expect(await result).toEqual({ kind: "open", socket });
  expect(socket.closed).toBe(false);
});

it("drops a server that cannot prove the secret or speaks out of turn", async () => {
  const squatter = new FakeSocket();
  const forged = handshake(squatter as unknown as WebSocket, PORT, SECRET);
  squatter.receive({ type: "challenge", nonce: "n" });
  const hello = await squatter.hello;
  // A proof relayed from another port must not pass.
  squatter.receive({
    type: "serverProof",
    proof: await proof(SECRET, "server", PORT + 1, hello.nonce),
  });
  expect(await forged).toEqual({ kind: "failed" });
  expect(squatter.closed).toBe(true);

  const eager = new FakeSocket();
  const early = handshake(eager as unknown as WebSocket, PORT, SECRET);
  eager.receive({ type: "cdp", id: 1, tabId: 1, method: "Page.navigate" });
  expect(await early).toEqual({ kind: "failed" });
  expect(eager.sent).toEqual([]);

  const rejected = new FakeSocket();
  const wrongCode = handshake(rejected as unknown as WebSocket, PORT, SECRET);
  rejected.onclose?.({ code: 1008 });
  expect(await wrongCode).toEqual({ kind: "closed", code: 1008 });
});
