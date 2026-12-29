import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  BROWSER_EXTENSION_CDP_ROUTE,
  BROWSER_EXTENSION_CLOSE,
  BROWSER_EXTENSION_ROUTE,
  type BrowserExtensionTab,
  type ExtensionToServer,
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
import { BrowserExtensionBundle, type ExtensionBundleInfo } from "./extensionBundle.ts";
import { constantTimeEqual, proof, verifyProof } from "./proof.ts";

const EXTENSION_ORIGIN = `chrome-extension://${HELIUM_EXTENSION_ID}`;
const HELLO_TIMEOUT = "2 seconds";
const POLICY_VIOLATION = 1008;
const MESSAGE_TOO_BIG = 1009;
const MAX_PRE_AUTH_FRAME_BYTES = 4096;
const MAX_POST_AUTH_FRAME_BYTES = 32 * 1024 * 1024;
const MAX_CONCURRENT_PRE_AUTH_HANDSHAKES = 8;

const ExtensionHelloMessage = Schema.Struct({
  type: Schema.Literal("hello"),
  proof: Schema.String,
  nonce: Schema.String,
  version: Schema.optional(Schema.String),
  bundleHash: Schema.optional(Schema.String),
});

const decodeHelloMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ExtensionHelloMessage));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOptionalString = (value: unknown): boolean =>
  value === undefined || typeof value === "string";

const isOptionalNumber = (value: unknown): boolean =>
  value === undefined || typeof value === "number";

const isOptionalBoolean = (value: unknown): boolean =>
  value === undefined || typeof value === "boolean";

const isOptionalDialog = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) && typeof value["type"] === "string" && typeof value["message"] === "string");

const isOptionalRpcError = (value: unknown): boolean =>
  value === undefined ||
  (isRecord(value) && typeof value["code"] === "number" && typeof value["message"] === "string");

const isValidTab = (value: unknown): value is BrowserExtensionTab =>
  isRecord(value) &&
  typeof value["tabId"] === "number" &&
  typeof value["url"] === "string" &&
  typeof value["title"] === "string" &&
  isOptionalBoolean(value["active"]) &&
  isOptionalBoolean(value["loading"]) &&
  isOptionalNumber(value["windowId"]) &&
  isOptionalNumber(value["index"]) &&
  isOptionalBoolean(value["pinned"]) &&
  isOptionalBoolean(value["audible"]) &&
  isOptionalBoolean(value["muted"]) &&
  isOptionalNumber(value["groupId"]) &&
  isOptionalNumber(value["openerTabId"]) &&
  isOptionalDialog(value["dialog"]);

const isValidTabCreatedItem = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["url"] === "string" &&
  isOptionalNumber(value["tabId"]) &&
  (value["tab"] === undefined || isValidTab(value["tab"])) &&
  isOptionalString(value["error"]);

const isValidTabClosedItem = (value: unknown): boolean =>
  isRecord(value) &&
  typeof value["tabId"] === "number" &&
  typeof value["closed"] === "boolean" &&
  isOptionalString(value["error"]);

const isValidExtensionMessage = (value: unknown): value is ExtensionToServer => {
  if (!isRecord(value) || typeof value["type"] !== "string") return false;
  switch (value["type"]) {
    case "ping":
      return isOptionalNumber(value["ts"]);
    case "tabs":
      return (
        Array.isArray(value["tabs"]) &&
        value["tabs"].every(isValidTab) &&
        isOptionalBoolean(value["paused"])
      );
    case "tabAdded":
    case "tabUpdated":
      return isValidTab(value["tab"]);
    case "tabRemoved":
      return typeof value["tabId"] === "number";
    case "state":
      return typeof value["paused"] === "boolean";
    case "cdpResult":
    case "actionResult":
      return typeof value["id"] === "number" && isOptionalRpcError(value["error"]);
    case "cdpEvent":
      return (
        typeof value["tabId"] === "number" &&
        isOptionalString(value["sessionId"]) &&
        typeof value["method"] === "string"
      );
    case "tabCreated":
      return (
        typeof value["requestId"] === "string" &&
        isOptionalNumber(value["tabId"]) &&
        (value["tab"] === undefined || isValidTab(value["tab"])) &&
        isOptionalString(value["error"])
      );
    case "tabsCreated":
      return (
        typeof value["requestId"] === "string" &&
        Array.isArray(value["results"]) &&
        value["results"].every(isValidTabCreatedItem)
      );
    case "tabClosed":
      return (
        typeof value["requestId"] === "string" &&
        typeof value["closed"] === "boolean" &&
        isOptionalString(value["error"])
      );
    case "tabsClosed":
      return (
        typeof value["requestId"] === "string" &&
        Array.isArray(value["results"]) &&
        value["results"].every(isValidTabClosedItem)
      );
    case "tabUnshared":
      return (
        typeof value["requestId"] === "string" &&
        typeof value["unshared"] === "boolean" &&
        isOptionalString(value["error"])
      );
    case "tabActivated":
      return typeof value["requestId"] === "string" && isOptionalString(value["error"]);
    case "hello":
      return (
        typeof value["proof"] === "string" &&
        typeof value["nonce"] === "string" &&
        isOptionalString(value["version"]) &&
        isOptionalString(value["bundleHash"])
      );
    default:
      return false;
  }
};

const parsePostAuthMessage = (raw: string): ExtensionToServer | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isValidExtensionMessage(parsed) ? parsed : undefined;
};

const isLoopbackAddress = (address: string | undefined) =>
  address === "::1" || (address !== undefined && /^(::ffff:)?127\./.test(address));

// Both clients dial 127.0.0.1. On a wildcard bind, a process squatting 127.0.0.1:port could relay
// to us over ::1 and the port-bound proof would still pass.
const DIALED_ADDRESSES = new Set(["127.0.0.1", "::ffff:127.0.0.1"]);

const PROXY_HEADERS = [
  "forwarded",
  "x-real-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "cf-ray",
  "cf-connecting-ip",
  "cdn-loop",
  "true-client-ip",
  "via",
] as const;

const isAllowedLoopbackHost = (hostHeader: string | undefined, localPort: number | undefined) => {
  if (hostHeader === undefined) return true;
  if (localPort === undefined) return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (normalized === `127.0.0.1:${localPort}`) return true;
  if ((localPort === 80 || localPort === 443) && normalized === "127.0.0.1") return true;
  return false;
};

// T3 Connect, Tailscale Serve, Cloudflare tunnels, and reverse proxies also reach us from loopback;
// proxy headers and a strict loopback Host check tell them apart and block DNS rebinding.
const isLocalRequest = (request: HttpServerRequest.HttpServerRequest) => {
  const { remoteAddress, localAddress, localPort } =
    NodeHttpServerRequest.toIncomingMessage(request).socket;
  if (PROXY_HEADERS.some((header) => request.headers[header] !== undefined)) return false;
  if (!isAllowedLoopbackHost(request.headers.host, localPort)) return false;
  return (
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

const computeUpdateAvailable = (
  hello: { readonly version?: string | undefined; readonly bundleHash?: string | undefined },
  bundleInfo: ExtensionBundleInfo,
): boolean =>
  (bundleInfo.bundledHash !== null &&
    hello.bundleHash !== undefined &&
    bundleInfo.bundledHash !== hello.bundleHash) ||
  (bundleInfo.bundledVersion !== null &&
    hello.version !== undefined &&
    bundleInfo.bundledVersion !== hello.version);

const extensionSession = Effect.fn("BrowserExtension.extensionSession")(function* (
  socket: Socket.Socket,
  port: number,
  onAuthenticated: () => void,
) {
  const hub = yield* BrowserExtensionHub;
  const pairing = yield* BrowserExtensionPairing;
  const bundleOpt = yield* Effect.serviceOption(BrowserExtensionBundle);
  const random = yield* SecureRandom.SecureRandom;
  const writer = yield* socket.writer;
  const send = (message: ServerToExtension) =>
    writer.write(JSON.stringify(message)).pipe(Effect.ignore);
  yield* Effect.gen(function* () {
    const pull = yield* Socket.readerString(socket);
    const nonce = Base64Url.encode(yield* random.randomBytes(32));
    yield* send({ type: "challenge", nonce });
    const [first, ...rest] = yield* pull.pipe(Effect.timeout(HELLO_TIMEOUT));
    if (first === undefined) {
      return yield* writer.write(new Socket.CloseEvent(POLICY_VIOLATION, "Invalid message"));
    }
    if (Buffer.byteLength(first, "utf8") > MAX_PRE_AUTH_FRAME_BYTES) {
      return yield* writer.write(new Socket.CloseEvent(MESSAGE_TOO_BIG, "Message too big"));
    }
    const hello = yield* decodeHelloMessage(first);
    // Read after the hello so a pairing code rotated during the handshake already counts.
    const secret = yield* pairing.secret;
    if (
      Option.isNone(secret) ||
      !verifyProof(secret.value, "extension", port, nonce, hello.proof)
    ) {
      return yield* writer.write(
        new Socket.CloseEvent(
          BROWSER_EXTENSION_CLOSE.proofRejected.code,
          BROWSER_EXTENSION_CLOSE.proofRejected.reason,
        ),
      );
    }
    onAuthenticated();
    const updateAvailable = Option.isSome(bundleOpt)
      ? computeUpdateAvailable(hello, yield* bundleOpt.value.info)
      : undefined;
    yield* send({
      type: "serverProof",
      proof: proof(secret.value, "server", port, hello.nonce),
      ...(updateAvailable === undefined ? {} : { updateAvailable }),
    });
    const link = yield* hub.attachExtension(send, {
      ...(hello.version === undefined ? {} : { version: hello.version }),
      ...(hello.bundleHash === undefined ? {} : { bundleHash: hello.bundleHash }),
    });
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
        for (const frame of frames) {
          if (Buffer.byteLength(frame, "utf8") > MAX_POST_AUTH_FRAME_BYTES) {
            return { code: MESSAGE_TOO_BIG, reason: "Message too big" } as const;
          }
          const message = parsePostAuthMessage(frame);
          if (message === undefined) {
            return { code: POLICY_VIOLATION, reason: "Invalid message" } as const;
          }
          yield* link.receive(message);
        }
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

const cdpSession = Effect.fn("BrowserExtension.cdpSession")(function* (socket: Socket.Socket) {
  const hub = yield* BrowserExtensionHub;
  const writer = yield* socket.writer;
  const pull = yield* Socket.readerString(socket);
  const client = yield* hub.connectClient((raw) => writer.write(raw).pipe(Effect.ignore));
  const forward = Effect.gen(function* () {
    while (true) {
      for (const frame of yield* pull) {
        if (Buffer.byteLength(frame, "utf8") > MAX_POST_AUTH_FRAME_BYTES) {
          yield* writer
            .write(new Socket.CloseEvent(MESSAGE_TOO_BIG, "Message too big"))
            .pipe(Effect.ignore);
          return;
        }
        yield* client.receive(frame);
      }
    }
  });
  yield* Effect.raceFirst(
    forward,
    client.dropped.pipe(
      Effect.andThen(
        writer.write(new Socket.CloseEvent(POLICY_VIOLATION, "Disconnected")).pipe(Effect.ignore),
      ),
    ),
  );
});

const makeRouteLayer = () => {
  let pendingPreAuth = 0;

  const extensionHandler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isLocalRequest(request) || request.headers.origin !== EXTENSION_ORIGIN) return forbidden;
    if (!isWebSocketUpgrade(request)) return HttpServerResponse.empty({ status: 400 });
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    const port = incoming.socket.localPort;
    if (port === undefined) return forbidden;
    if (Option.isNone(yield* (yield* BrowserExtensionPairing).secret)) return forbidden;
    if (pendingPreAuth >= MAX_CONCURRENT_PRE_AUTH_HANDSHAKES) {
      return HttpServerResponse.empty({ status: 429 });
    }
    pendingPreAuth += 1;
    let released = false;
    const releasePreAuth = () => {
      if (released) return;
      released = true;
      pendingPreAuth = Math.max(0, pendingPreAuth - 1);
    };
    // Loopback sockets do not benefit from perMessageDeflate and it wastes CPU on screenshots.
    delete incoming.headers["sec-websocket-extensions"];
    yield* Effect.gen(function* () {
      yield* extensionSession(yield* request.upgrade, port, releasePreAuth);
    }).pipe(Effect.scoped, Effect.ensuring(Effect.sync(releasePreAuth)), Effect.ignoreCause);
    return HttpServerResponse.empty();
  });

  const cdpHandler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Browsers always send Origin; a CDP client is a local process, so any page is refused.
    if (!isLocalRequest(request) || request.headers.origin !== undefined) return forbidden;
    const pairing = yield* BrowserExtensionPairing;
    if (Option.isNone(yield* pairing.secret)) return forbidden;
    const token = yield* pairing.cdpToken;
    if (!constantTimeEqual(`Bearer ${token}`, request.headers.authorization ?? "")) {
      return HttpServerResponse.empty({ status: 401 });
    }
    if (!isWebSocketUpgrade(request)) return HttpServerResponse.empty({ status: 400 });
    delete NodeHttpServerRequest.toIncomingMessage(request).headers["sec-websocket-extensions"];
    yield* Effect.gen(function* () {
      return yield* cdpSession(yield* request.upgrade);
    }).pipe(Effect.scoped, Effect.ignoreCause);
    return HttpServerResponse.empty();
  });

  return Layer.mergeAll(
    HttpRouter.add("GET", BROWSER_EXTENSION_ROUTE, extensionHandler),
    HttpRouter.add("GET", BROWSER_EXTENSION_CDP_ROUTE, cdpHandler),
  );
};

export const routeLayer = Layer.suspend(makeRouteLayer);
