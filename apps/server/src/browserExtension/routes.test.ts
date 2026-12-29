import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { HELIUM_EXTENSION_ID } from "@t3tools/contracts/browserExtension";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import { BrowserExtensionHub, layer as hubLayer } from "./BrowserExtensionHub.ts";
import { BrowserExtensionPairing } from "./BrowserExtensionPairing.ts";
import { proof } from "./proof.ts";
import { routeLayer } from "./routes.ts";

const SECRET = new Uint8Array(32).fill(7);
const CDP_TOKEN = "cdp-token";

const serve = Effect.gen(function* () {
  const services = yield* Layer.build(
    HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(hubLayer),
      Layer.provide(
        Layer.succeed(
          BrowserExtensionPairing,
          BrowserExtensionPairing.of({
            secret: Effect.succeedSome(SECRET),
            pairingCode: () => Effect.succeed("unused"),
            cdpToken: Effect.succeed(CDP_TOKEN),
          }),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const address = new URL(
    HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
  );
  return {
    origin: `ws://${address.host}`,
    port: Number(address.port),
    hub: Context.get(services, BrowserExtensionHub),
  };
});

const open = (url: string, options: NodeWS.ClientOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => new NodeWS.WebSocket(url, options)),
    (socket) => Effect.sync(() => socket.terminate()),
  );

const refusalStatus = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<number | undefined>((resolve, reject) => {
        client.on("unexpected-response", (_request, response) => resolve(response.statusCode));
        client.on("open", () => reject(new Error("upgraded")));
        client.on("error", reject);
      }),
  );

it.effect("cdp route rejects a wrong token and any Origin header", () =>
  Effect.gen(function* () {
    const server = yield* serve;
    const url = `${server.origin}/api/browser-extension/cdp`;
    const wrongToken = yield* open(url, { headers: { Authorization: "Bearer wrong" } });
    expect(yield* refusalStatus(wrongToken)).toBe(401);
    const withOrigin = yield* open(url, {
      origin: "http://localhost:3773",
      headers: { Authorization: `Bearer ${CDP_TOKEN}` },
    });
    expect(yield* refusalStatus(withOrigin)).toBe(403);
  }),
);

it.effect("extension route drops a wrong proof", () =>
  Effect.gen(function* () {
    const server = yield* serve;
    const client = yield* open(`${server.origin}/api/browser-extension`, {
      origin: `chrome-extension://${HELIUM_EXTENSION_ID}`,
    });
    const received: unknown[] = [];
    const closeCode = yield* Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          client.on("error", reject);
          client.on("close", (code) => resolve(code));
          client.on("message", (data: Buffer) => {
            const message = JSON.parse(data.toString()) as { type: string; nonce?: string };
            received.push(message);
            // Anything past the challenge means the proof was accepted; end now instead of hanging.
            if (message.type !== "challenge" || message.nonce === undefined) return client.close();
            const otherSecret = new Uint8Array(32).fill(9);
            client.send(
              JSON.stringify({
                type: "hello",
                proof: proof(otherSecret, "extension", server.port, message.nonce),
                nonce: "extension-nonce",
              }),
            );
          });
        }),
    );
    expect(closeCode).toBe(1008);
    expect(received).toEqual([{ type: "challenge", nonce: expect.any(String) }]);
    expect((yield* server.hub.status).connected).toBe(false);
  }),
);
