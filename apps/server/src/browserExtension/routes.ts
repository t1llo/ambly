import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  BROWSER_EXTENSION_CDP_ROUTE,
  BROWSER_EXTENSION_CLOSE,
  BROWSER_EXTENSION_ROUTE,
  ExtensionToServer,
  HELIUM_EXTENSION_ID,
  type ServerToExtension,
} from "@t3tools/contracts/browserExtension";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { BrowserExtensionHub } from "./BrowserExtensionHub.ts";
import { BrowserExtensionPairing } from "./BrowserExtensionPairing.ts";
import { constantTimeEqual, proof, verifyProof } from "./proof.ts";

const EXTENSION_ORIGIN = `chrome-extension://${HELIUM_EXTENSION_ID}`;
const HELLO_TIMEOUT = "10 seconds";
const POLICY_VIOLATION = 1008;

const decodeExtensionMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionToServer));

const isLoopbackAddress = (address: string | undefined) =>
  address === "::1" || (address !== undefined && /^(::ffff:)?127\./.test(address));

// Both clients dial 127.0.0.1. On a wildcard bind, a process squatting 127.0.0.1:port could relay
// to us over ::1 and the port-bound proof would still pass.
const DIALED_ADDRESSES = new Set(["127.0.0.1", "::ffff:127.0.0.1"]);

// T3 Connect and Tailscale Serve also reach us from loopback; their forwarding headers tell them apart.
const isLocalRequest = (request: HttpServerRequest.HttpServerRequest) => {
  const { remoteAddress, localAddress } = NodeHttpServerRequest.toIncomingMessage(request).socket;
  return (
    request.headers["x-forwarded-for"] === undefined &&
    request.headers["x-forwarded-host"] === undefined &&
    request.headers["x-forwarded-proto"] === undefined &&
    isLoopbackAddress(remoteAddress) &&
    localAddress !== undefined &&
    DIALED_ADDRESSES.has(localAddress)
  );
};

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forbidden = HttpServerResponse.empty({ status: 403 });

const sameSecret = (a: Uint8Array, b: Uint8Array) =>
  constantTimeEqual(Base64Url.encode(a), Base64Url.encode(b));

const extensionSession = Effect.fn("BrowserExtension.extensionSession")(function* (
  socket: Socket.Socket,
  port: number,
) {
  const hub = yield* BrowserExtensionHub;
  const pairing = yield* BrowserExtensionPairing;
  const random = yield* SecureRandom.SecureRandom;
  const writer = yield* socket.writer;
  const send = (message: ServerToExtension) =>
    writer.write(JSON.stringify(message)).pipe(Effect.ignore);
  yield* Effect.gen(function* () {
    const pull = yield* Socket.readerString(socket);
    const nonce = Base64Url.encode(yield* random.randomBytes(32));
    yield* send({ type: "challenge", nonce });
    const [first, ...rest] = yield* pull.pipe(Effect.timeout(HELLO_TIMEOUT));
    const hello = yield* decodeExtensionMessage(first);
    // Read after the hello so a pairing code rotated during the handshake already counts.
    const secret = yield* pairing.secret;
    if (
      hello.type !== "hello" ||
      Option.isNone(secret) ||
      !verifyProof(secret.value, "extension", port, nonce, hello.proof)
    ) {
      return yield* writer.write(new Socket.CloseEvent(POLICY_VIOLATION, "Pairing proof rejected"));
    }
    yield* send({ type: "serverProof", proof: proof(secret.value, "server", port, hello.nonce) });
    const link = yield* hub.attachExtension(send);
    // A rotation between that read and the attach found nothing to revoke, so check once more.
    const current = yield* pairing.secret;
    if (Option.isNone(current) || !sameSecret(current.value, secret.value)) {
      return yield* writer.write(
        new Socket.CloseEvent(
          BROWSER_EXTENSION_CLOSE.revoked.code,
          BROWSER_EXTENSION_CLOSE.revoked.reason,
        ),
      );
    }
    const forward = Effect.gen(function* () {
      let frames: ReadonlyArray<string> = rest;
      while (true) {
        for (const frame of frames) yield* link.receive(yield* decodeExtensionMessage(frame));
        frames = yield* pull;
      }
    });
    const close = yield* Effect.raceFirst(forward, link.dropped);
    yield* writer.write(new Socket.CloseEvent(close.code, close.reason));
  }).pipe(
    Effect.catch(() =>
      writer.write(new Socket.CloseEvent(POLICY_VIOLATION, "Invalid message")).pipe(Effect.ignore),
    ),
  );
});

const extensionHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!isLocalRequest(request) || request.headers.origin !== EXTENSION_ORIGIN) return forbidden;
  if (!isWebSocketUpgrade(request)) return HttpServerResponse.empty({ status: 400 });
  const port = NodeHttpServerRequest.toIncomingMessage(request).socket.localPort;
  if (port === undefined) return forbidden;
  if (Option.isNone(yield* (yield* BrowserExtensionPairing).secret)) return forbidden;
  yield* Effect.gen(function* () {
    yield* extensionSession(yield* request.upgrade, port);
  }).pipe(Effect.scoped, Effect.ignoreCause);
  return HttpServerResponse.empty();
});

const cdpSession = Effect.fn("BrowserExtension.cdpSession")(function* (socket: Socket.Socket) {
  const hub = yield* BrowserExtensionHub;
  const writer = yield* socket.writer;
  const pull = yield* Socket.readerString(socket);
  const client = yield* hub.connectClient((raw) => writer.write(raw).pipe(Effect.ignore));
  while (true) {
    for (const frame of yield* pull) yield* client.receive(frame);
  }
});

const cdpHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  // Browsers always send Origin; a CDP client is a local process, so any page is refused.
  if (!isLocalRequest(request) || request.headers.origin !== undefined) return forbidden;
  const token = yield* (yield* BrowserExtensionPairing).cdpToken;
  if (!constantTimeEqual(`Bearer ${token}`, request.headers.authorization ?? "")) {
    return HttpServerResponse.empty({ status: 401 });
  }
  if (!isWebSocketUpgrade(request)) return HttpServerResponse.empty({ status: 400 });
  yield* Effect.gen(function* () {
    return yield* cdpSession(yield* request.upgrade);
  }).pipe(Effect.scoped, Effect.ignoreCause);
  return HttpServerResponse.empty();
});

export const routeLayer = Layer.mergeAll(
  HttpRouter.add("GET", BROWSER_EXTENSION_ROUTE, extensionHandler),
  HttpRouter.add("GET", BROWSER_EXTENSION_CDP_ROUTE, cdpHandler),
);
