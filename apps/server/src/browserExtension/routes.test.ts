import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import {
  BROWSER_EXTENSION_CDP_ROUTE,
  BROWSER_EXTENSION_CLOSE,
  BROWSER_EXTENSION_ROUTE,
  HELIUM_EXTENSION_ID,
} from "@t3tools/contracts/browserExtension";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";

import * as ServerConfig from "../config.ts";
import { BrowserExtensionHub, layer as hubLayer } from "./BrowserExtensionHub.ts";
import { BrowserExtensionPairing } from "./BrowserExtensionPairing.ts";
import { cdpConfigPath, writeCdpConfigFile } from "./cdpConfigFile.ts";
import { BrowserExtensionBundle, type ExtensionBundleInfo } from "./extensionBundle.ts";
import { proof } from "./proof.ts";
import { routeLayer } from "./routes.ts";

const SECRET = new Uint8Array(32).fill(7);
const CDP_TOKEN = "cdp-token";
const EXTENSION_ORIGIN = `chrome-extension://${HELIUM_EXTENSION_ID}`;

const makePairingLayer = (paired: boolean) =>
  Layer.succeed(
    BrowserExtensionPairing,
    BrowserExtensionPairing.of({
      secret: Effect.succeed(paired ? Option.some(SECRET) : Option.none()),
      isPaired: Effect.succeed(paired),
      pairingCode: () => Effect.succeed("unused"),
      unpair: Effect.void,
      cdpToken: Effect.succeed(CDP_TOKEN),
      changes: Stream.empty,
    }),
  );

const serve = (options?: {
  readonly paired?: boolean;
  readonly bundleInfo?: ExtensionBundleInfo;
}) =>
  Effect.gen(function* () {
    const baseLayer = HttpRouter.serve(routeLayer, { disableListenLog: true }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(hubLayer),
      Layer.provide(makePairingLayer(options?.paired ?? true)),
      Layer.provide(NodeCrypto.layer),
    );
    const layer =
      options?.bundleInfo === undefined
        ? baseLayer
        : baseLayer.pipe(
            Layer.provide(
              Layer.succeed(
                BrowserExtensionBundle,
                BrowserExtensionBundle.of({
                  info: Effect.succeed(options.bundleInfo),
                  sync: Effect.succeed(options.bundleInfo),
                }),
              ),
            ),
          );
    const services = yield* Layer.build(layer);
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

const nextJsonMessage = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const onMessage = (data: Buffer) => {
          cleanup();
          resolve(JSON.parse(data.toString()) as Record<string, unknown>);
        };
        const onClose = (code: number) => {
          cleanup();
          reject(new Error(`WebSocket closed unexpectedly with code ${code}`));
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          client.off("message", onMessage);
          client.off("close", onClose);
          client.off("error", onError);
        };
        client.on("message", onMessage);
        client.on("close", onClose);
        client.on("error", onError);
      }),
  );

const nextCloseCode = (client: NodeWS.WebSocket) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const onClose = (code: number) => {
          cleanup();
          resolve(code);
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          client.off("close", onClose);
          client.off("error", onError);
        };
        client.on("close", onClose);
        client.on("error", onError);
      }),
  );

const authenticateExtension = (
  port: number,
  client: NodeWS.WebSocket,
  extra?: { readonly version?: string; readonly bundleHash?: string },
) =>
  Effect.gen(function* () {
    const challenge = yield* nextJsonMessage(client);
    expect(challenge["type"]).toBe("challenge");
    const serverNonce = String(challenge["nonce"]);
    const extNonce = "ext-nonce-123";
    client.send(
      JSON.stringify({
        type: "hello",
        proof: proof(SECRET, "extension", port, serverNonce),
        nonce: extNonce,
        ...extra,
      }),
    );
    const serverProof = yield* nextJsonMessage(client);
    return { serverProof, extNonce };
  });

it.effect("cdp route rejects a wrong token and any Origin header", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const url = `${server.origin}${BROWSER_EXTENSION_CDP_ROUTE}`;
    const wrongToken = yield* open(url, { headers: { Authorization: "Bearer wrong" } });
    expect(yield* refusalStatus(wrongToken)).toBe(401);
    const withOrigin = yield* open(url, {
      origin: "http://localhost:3773",
      headers: { Authorization: `Bearer ${CDP_TOKEN}` },
    });
    expect(yield* refusalStatus(withOrigin)).toBe(403);
  }),
);

it.effect("rejects proxy and Cloudflare/tunnel headers with 403 on both routes", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const extUrl = `${server.origin}${BROWSER_EXTENSION_ROUTE}`;
    const cdpUrl = `${server.origin}${BROWSER_EXTENSION_CDP_ROUTE}`;

    for (const proxyHeader of [
      { Forwarded: "for=192.0.2.1;proto=https" },
      { "x-real-ip": "192.0.2.1" },
      { "x-forwarded-for": "192.0.2.1" },
      { "x-forwarded-host": "tunnel.example" },
      { "x-forwarded-proto": "https" },
      { "cf-ray": "8a1b2c3d4e5f6789-SJC" },
      { "cf-connecting-ip": "203.0.113.10" },
      { "cdn-loop": "cloudflare" },
      { "true-client-ip": "203.0.113.10" },
      { via: "1.1 cloudflare" },
    ]) {
      const extClient = yield* open(extUrl, {
        origin: EXTENSION_ORIGIN,
        headers: proxyHeader,
      });
      expect(yield* refusalStatus(extClient)).toBe(403);

      const cdpClient = yield* open(cdpUrl, {
        headers: {
          Authorization: `Bearer ${CDP_TOKEN}`,
          ...proxyHeader,
        },
      });
      expect(yield* refusalStatus(cdpClient)).toBe(403);
    }
  }),
);

it.effect("rejects non-loopback Host headers with 403 on both routes", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const extUrl = `${server.origin}${BROWSER_EXTENSION_ROUTE}`;
    const cdpUrl = `${server.origin}${BROWSER_EXTENSION_CDP_ROUTE}`;

    for (const host of ["evil.example:3773", `127.0.0.1:${server.port + 1}`]) {
      const extClient = yield* open(extUrl, {
        origin: EXTENSION_ORIGIN,
        headers: { Host: host },
      });
      expect(yield* refusalStatus(extClient)).toBe(403);

      const cdpClient = yield* open(cdpUrl, {
        headers: {
          Authorization: `Bearer ${CDP_TOKEN}`,
          Host: host,
        },
      });
      expect(yield* refusalStatus(cdpClient)).toBe(403);
    }
  }),
);

it.effect("rejects unpaired requests to both cdp and extension routes with 403", () =>
  Effect.gen(function* () {
    const server = yield* serve({ paired: false });
    const cdpClient = yield* open(`${server.origin}${BROWSER_EXTENSION_CDP_ROUTE}`, {
      headers: { Authorization: `Bearer ${CDP_TOKEN}` },
    });
    expect(yield* refusalStatus(cdpClient)).toBe(403);

    const extClient = yield* open(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
      origin: EXTENSION_ORIGIN,
    });
    expect(yield* refusalStatus(extClient)).toBe(403);
  }),
);

it.effect(
  "strips sec-websocket-extensions so permessage-deflate is not negotiated on loopback",
  () =>
    Effect.gen(function* () {
      const server = yield* serve();

      const negotiatedFor = (url: string, options: NodeWS.ClientOptions) =>
        Effect.gen(function* () {
          const client = yield* open(url, { ...options, perMessageDeflate: true });
          return yield* Effect.promise(
            () =>
              new Promise<string | undefined>((resolve, reject) => {
                client.on("upgrade", (response) =>
                  resolve(response.headers["sec-websocket-extensions"]),
                );
                client.on("unexpected-response", (_req, res) =>
                  reject(new Error(`Refused with ${res.statusCode}`)),
                );
                client.on("error", reject);
              }),
          );
        });

      expect(
        yield* negotiatedFor(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
          origin: EXTENSION_ORIGIN,
        }),
      ).toBeUndefined();

      expect(
        yield* negotiatedFor(`${server.origin}${BROWSER_EXTENSION_CDP_ROUTE}`, {
          headers: { Authorization: `Bearer ${CDP_TOKEN}` },
        }),
      ).toBeUndefined();
    }),
);

it.effect("extension route drops a wrong proof with 4003", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const client = yield* open(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
      origin: EXTENSION_ORIGIN,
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
    expect(closeCode).toBe(BROWSER_EXTENSION_CLOSE.proofRejected.code);
    expect(received).toEqual([{ type: "challenge", nonce: expect.any(String) }]);
    expect((yield* server.hub.status).connected).toBe(false);
  }),
);

it.effect("extension route rejects pre-auth frames larger than 4 KB with 1009", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const client = yield* open(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
      origin: EXTENSION_ORIGIN,
    });
    const closeCode = yield* Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          client.on("error", reject);
          client.on("close", (code) => resolve(code));
          client.on("message", () => {
            client.send(
              JSON.stringify({
                type: "hello",
                proof: "unused",
                nonce: "x".repeat(5_000),
              }),
            );
          });
        }),
    );
    expect(closeCode).toBe(1009);
    expect((yield* server.hub.status).connected).toBe(false);
  }),
);

it.effect("passes hello version and bundleHash into hub.status and replies to ping with pong", () =>
  Effect.gen(function* () {
    const server = yield* serve();
    const client = yield* open(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
      origin: EXTENSION_ORIGIN,
    });

    const challenge = yield* nextJsonMessage(client);
    expect(challenge["type"]).toBe("challenge");
    const serverNonce = String(challenge["nonce"]);
    const extNonce = "ext-nonce-123";

    client.send(
      JSON.stringify({
        type: "hello",
        proof: proof(SECRET, "extension", server.port, serverNonce),
        nonce: extNonce,
        version: "0.2.5",
        bundleHash: "deadbeef12345678",
      }),
    );

    const serverProof = yield* nextJsonMessage(client);
    expect(serverProof).toEqual({
      type: "serverProof",
      proof: proof(SECRET, "server", server.port, extNonce),
    });

    // Await a post-auth round-trip so hub.attachExtension has definitely completed.
    client.send(JSON.stringify({ type: "ping", ts: 123456789 }));
    expect(yield* nextJsonMessage(client)).toEqual({ type: "pong", ts: 123456789 });

    client.send(JSON.stringify({ type: "ping" }));
    expect(yield* nextJsonMessage(client)).toEqual({ type: "pong" });

    expect(yield* server.hub.status).toEqual({
      connected: true,
      paused: false,
      tabCount: 0,
      tabs: [],
      connectedVersion: "0.2.5",
      connectedBundleHash: "deadbeef12345678",
    });
  }),
);

it.effect(
  "sets serverProof.updateAvailable based on whether BrowserExtensionBundle hash matches hello.bundleHash",
  () =>
    Effect.gen(function* () {
      const server = yield* serve({
        bundleInfo: {
          extensionPath: "/tmp/ambly-ext",
          bundledVersion: "0.2.5",
          bundledHash: "abcdef0123456789",
        },
      });
      const extUrl = `${server.origin}${BROWSER_EXTENSION_ROUTE}`;

      const staleClient = yield* open(extUrl, { origin: EXTENSION_ORIGIN });
      const staleAuth = yield* authenticateExtension(server.port, staleClient, {
        version: "0.2.5",
        bundleHash: "0000000000000000",
      });
      expect(staleAuth.serverProof).toEqual({
        type: "serverProof",
        proof: proof(SECRET, "server", server.port, staleAuth.extNonce),
        updateAvailable: true,
      });

      const currentClient = yield* open(extUrl, { origin: EXTENSION_ORIGIN });
      const currentAuth = yield* authenticateExtension(server.port, currentClient, {
        version: "0.2.5",
        bundleHash: "abcdef0123456789",
      });
      expect(currentAuth.serverProof).toEqual({
        type: "serverProof",
        proof: proof(SECRET, "server", server.port, currentAuth.extNonce),
        updateAvailable: false,
      });
    }),
);

it.effect(
  "validates tabsCreated, tabsClosed, and tabUnshared post-auth frames cleanly and rejects malformed batch frames",
  () =>
    Effect.gen(function* () {
      const server = yield* serve();
      const client = yield* open(`${server.origin}${BROWSER_EXTENSION_ROUTE}`, {
        origin: EXTENSION_ORIGIN,
      });
      yield* authenticateExtension(server.port, client, {
        version: "0.2.5",
        bundleHash: "abcdef0123456789",
      });

      // Ensure hub.attachExtension has completed before issuing hub RPCs.
      client.send(JSON.stringify({ type: "ping", ts: 1 }));
      expect(yield* nextJsonMessage(client)).toEqual({ type: "pong", ts: 1 });

      const createFiber = yield* Effect.forkChild(
        server.hub.createTabs(["https://one.example/", "https://two.example/"], { active: false }),
      );
      const createMsg = yield* nextJsonMessage(client);
      expect(createMsg).toMatchObject({
        type: "createTabs",
        urls: ["https://one.example/", "https://two.example/"],
        active: false,
      });
      client.send(
        JSON.stringify({
          type: "tabsCreated",
          requestId: createMsg["requestId"],
          results: [
            {
              url: "https://one.example/",
              tabId: 21,
              tab: { tabId: 21, url: "https://one.example/", title: "One" },
            },
            { url: "https://two.example/", error: "Blocked domain" },
          ],
        }),
      );
      expect(yield* Fiber.join(createFiber)).toEqual([
        {
          url: "https://one.example/",
          tabId: 21,
          tab: { tabId: 21, url: "https://one.example/", title: "One" },
        },
        { url: "https://two.example/", error: "Blocked domain" },
      ]);
      expect((yield* server.hub.status).tabCount).toBe(1);

      const closeFiber = yield* Effect.forkChild(server.hub.closeTabs([21, 99]));
      const closeMsg = yield* nextJsonMessage(client);
      expect(closeMsg).toMatchObject({ type: "closeTabs", tabIds: [21, 99] });
      client.send(
        JSON.stringify({
          type: "tabsClosed",
          requestId: closeMsg["requestId"],
          results: [
            { tabId: 21, closed: true },
            { tabId: 99, closed: false, error: "Tab is not shared" },
          ],
        }),
      );
      expect(yield* Fiber.join(closeFiber)).toEqual([
        { tabId: 21, closed: true },
        { tabId: 99, closed: false, error: "Tab is not shared" },
      ]);

      const unshareFiber = yield* Effect.forkChild(server.hub.unshareTab(21));
      const unshareMsg = yield* nextJsonMessage(client);
      expect(unshareMsg).toMatchObject({ type: "unshareTab", tabId: 21 });
      client.send(
        JSON.stringify({
          type: "tabUnshared",
          requestId: unshareMsg["requestId"],
          unshared: true,
        }),
      );
      expect(yield* Fiber.join(unshareFiber)).toBe(true);

      // Connection stays healthy after all three post-auth frames.
      client.send(JSON.stringify({ type: "ping", ts: 2 }));
      expect(yield* nextJsonMessage(client)).toEqual({ type: "pong", ts: 2 });

      // Malformed tabsCreated frame closes the connection with policy violation (1008).
      const closeCodePromise = nextCloseCode(client);
      client.send(JSON.stringify({ type: "tabsCreated", requestId: "bad" }));
      expect(yield* closeCodePromise).toBe(1008);
    }),
);

it.effect(
  "writeCdpConfigFile writes 0o600 config when paired and removes stale file when unpaired",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const filePath = cdpConfigPath(config.stateDir, path);

      yield* writeCdpConfigFile(3781).pipe(Effect.provide(makePairingLayer(true)));

      expect(yield* fs.exists(filePath)).toBe(true);
      const stat = yield* fs.stat(filePath);
      expect(stat.mode & 0o777).toBe(0o600);
      const dirStat = yield* fs.stat(path.dirname(filePath));
      expect(dirStat.mode & 0o777).toBe(0o700);

      const contents = JSON.parse(yield* fs.readFileString(filePath)) as {
        readonly wsEndpoint: string;
        readonly wsHeaders: string;
      };
      expect(contents).toEqual({
        wsEndpoint: `ws://127.0.0.1:3781${BROWSER_EXTENSION_CDP_ROUTE}`,
        wsHeaders: JSON.stringify({ Authorization: `Bearer ${CDP_TOKEN}` }),
      });

      yield* writeCdpConfigFile(3781).pipe(Effect.provide(makePairingLayer(false)));
      expect(yield* fs.exists(filePath)).toBe(false);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-cdp-config-test-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
