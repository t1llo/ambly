import type {
  ExtensionToServer,
  ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import {
  constantTimeEqual,
  decodePairingCode,
  importHmacKey,
  proof,
  randomNonce,
} from "./proof.ts";

// Copies of contracts values (importing them would bundle Effect); connection.test.ts keeps them equal.
export const FIRST_PORT = 3773;
export const LAST_PORT = 3793;
export const ROUTE = "/api/browser-extension";
export const CLOSE_REPLACED = 4001;
export const CLOSE_REVOKED = 4002;
export const CLOSE_PROOF_REJECTED = 4003;

export const RECONNECT_ALARM = "reconnect";
const RECONNECT_MIN_MINUTES = 0.5;
const RECONNECT_MAX_MINUTES = 2;
const FAST_RETRY_DELAYS_MS = [500, 1_500, 3_000, 5_000, 10_000] as const;
const REPLACED_BACKOFF_MS = 5 * 60_000;
export const LAST_PORT_TIMEOUT_MS = 600;
export const HANDSHAKE_TIMEOUT_MS = 1_000;
const PING_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 6_000;

const WS_OPEN = typeof WebSocket === "function" ? WebSocket.OPEN : 1;

export type ConnectionStatus =
  | "unpaired"
  | "connecting"
  | "connected"
  | "disconnected"
  | "replaced"
  | "revoked";

export type HandshakeResult =
  | {
      readonly kind: "open";
      readonly socket: WebSocket;
      readonly port: number;
      readonly updateAvailable?: boolean;
    }
  | { readonly kind: "closed"; readonly code: number; readonly challenged: boolean }
  | { readonly kind: "failed" };

export const parseJson = (text: unknown): unknown => {
  try {
    return JSON.parse(String(text));
  } catch {
    return undefined;
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === "string";

const isOptionalBoolean = (value: unknown): value is boolean | undefined =>
  value === undefined || typeof value === "boolean";

const isOptionalFiniteNumber = (value: unknown): value is number | undefined =>
  value === undefined || isFiniteNumber(value);

const isOptionalWaitUntil = (
  value: unknown,
): value is "none" | "domcontentloaded" | "load" | undefined =>
  value === undefined || value === "none" || value === "domcontentloaded" || value === "load";

const fieldOf = (message: unknown, key: string): unknown =>
  typeof message === "object" && message !== null ? Reflect.get(message, key) : undefined;

const extensionVersion = (): string => {
  try {
    return chrome.runtime.getManifest().version;
  } catch {
    return "0.2.0";
  }
};

/** Strictly validates incoming frames against ServerToExtension so malformed messages never crash handlers. */
export const parseServerMessage = (raw: unknown): ServerToExtension | undefined => {
  if (!isRecord(raw)) return undefined;
  const type = raw["type"];
  switch (type) {
    case "pong": {
      const ts = raw["ts"];
      if (!isOptionalFiniteNumber(ts)) return undefined;
      return ts === undefined ? { type: "pong" } : { type: "pong", ts };
    }
    case "serverState": {
      const updateAvailable = raw["updateAvailable"];
      if (typeof updateAvailable !== "boolean") return undefined;
      return { type: "serverState", updateAvailable };
    }
    case "setPaused": {
      const paused = raw["paused"];
      if (typeof paused !== "boolean") return undefined;
      return { type: "setPaused", paused };
    }
    case "cdp": {
      const id = raw["id"];
      const tabId = raw["tabId"];
      const sessionId = raw["sessionId"];
      const method = raw["method"];
      if (
        !isFiniteNumber(id) ||
        !isFiniteNumber(tabId) ||
        !isOptionalString(sessionId) ||
        typeof method !== "string"
      ) {
        return undefined;
      }
      const params = raw["params"];
      return {
        type: "cdp",
        id,
        tabId,
        ...(sessionId === undefined ? {} : { sessionId }),
        method,
        ...(params === undefined ? {} : { params }),
      };
    }
    case "action": {
      const id = raw["id"];
      const tabId = raw["tabId"];
      const action = raw["action"];
      const params = raw["params"];
      if (
        !isFiniteNumber(id) ||
        !isOptionalFiniteNumber(tabId) ||
        typeof action !== "string" ||
        (params !== undefined && !isRecord(params))
      ) {
        return undefined;
      }
      return {
        type: "action",
        id,
        ...(tabId === undefined ? {} : { tabId }),
        action,
        ...(params === undefined ? {} : { params }),
      };
    }
    case "createTab": {
      const requestId = raw["requestId"];
      const url = raw["url"];
      const active = raw["active"];
      if (typeof requestId !== "string" || typeof url !== "string" || !isOptionalBoolean(active)) {
        return undefined;
      }
      return {
        type: "createTab",
        requestId,
        url,
        ...(active === undefined ? {} : { active }),
      };
    }
    case "createTabs": {
      const requestId = raw["requestId"];
      const urls = raw["urls"];
      const active = raw["active"];
      const waitUntil = raw["waitUntil"];
      const timeoutMs = raw["timeoutMs"];
      if (
        typeof requestId !== "string" ||
        !Array.isArray(urls) ||
        !urls.every((entry): entry is string => typeof entry === "string") ||
        !isOptionalBoolean(active) ||
        !isOptionalWaitUntil(waitUntil) ||
        !isOptionalFiniteNumber(timeoutMs)
      ) {
        return undefined;
      }
      return {
        type: "createTabs",
        requestId,
        urls,
        ...(active === undefined ? {} : { active }),
        ...(waitUntil === undefined ? {} : { waitUntil }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      };
    }
    case "closeTab": {
      const requestId = raw["requestId"];
      const tabId = raw["tabId"];
      if (!isOptionalString(requestId) || !isFiniteNumber(tabId)) return undefined;
      return {
        type: "closeTab",
        ...(requestId === undefined ? {} : { requestId }),
        tabId,
      };
    }
    case "closeTabs": {
      const requestId = raw["requestId"];
      const tabIds = raw["tabIds"];
      if (
        typeof requestId !== "string" ||
        !Array.isArray(tabIds) ||
        !tabIds.every(isFiniteNumber)
      ) {
        return undefined;
      }
      return { type: "closeTabs", requestId, tabIds };
    }
    case "unshareTab": {
      const requestId = raw["requestId"];
      const tabId = raw["tabId"];
      if (!isOptionalString(requestId) || !isFiniteNumber(tabId)) return undefined;
      return {
        type: "unshareTab",
        ...(requestId === undefined ? {} : { requestId }),
        tabId,
      };
    }
    case "activateTab": {
      const requestId = raw["requestId"];
      const tabId = raw["tabId"];
      const focusWindow = raw["focusWindow"];
      if (
        !isOptionalString(requestId) ||
        !isFiniteNumber(tabId) ||
        !isOptionalBoolean(focusWindow)
      ) {
        return undefined;
      }
      return {
        type: "activateTab",
        ...(requestId === undefined ? {} : { requestId }),
        tabId,
        ...(focusWindow === undefined ? {} : { focusWindow }),
      };
    }
    case "releaseTab": {
      const tabId = raw["tabId"];
      if (!isFiniteNumber(tabId)) return undefined;
      return { type: "releaseTab", tabId };
    }
    case "setTabWatching": {
      const tabId = raw["tabId"];
      const watching = raw["watching"];
      if (!isFiniteNumber(tabId) || typeof watching !== "boolean") return undefined;
      return { type: "setTabWatching", tabId, watching };
    }
    case "reloadExtension":
      return { type: "reloadExtension" };
    default:
      return undefined;
  }
};

const safeClose = (target: WebSocket) => {
  try {
    target.close();
  } catch {
    // Ignore close errors on already-closed sockets.
  }
};

/** Resolves `open` only once the server proved the secret for this port; any other frame fails. */
export const handshake = (
  socket: WebSocket,
  port: number,
  secretOrKey: Uint8Array | CryptoKey,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<HandshakeResult> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      safeClose(socket);
      return resolve({ kind: "failed" });
    }
    let done = false;
    let challenged = false;
    let expectedServerProof: string | undefined;
    const finish = (result: HandshakeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.onmessage = null;
      socket.onclose = null;
      if (result.kind === "failed") safeClose(socket);
      resolve(result);
    };
    const onAbort = () => finish({ kind: "failed" });
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish({ kind: "failed" }), timeoutMs);
    socket.onclose = (event) => finish({ kind: "closed", code: event.code, challenged });
    socket.onmessage = (event) => {
      const message = parseJson(event.data);
      const type = fieldOf(message, "type");
      if (expectedServerProof !== undefined) {
        const candidate = fieldOf(message, "proof");
        const valid =
          type === "serverProof" &&
          typeof candidate === "string" &&
          constantTimeEqual(expectedServerProof, candidate);
        if (!valid) return finish({ kind: "failed" });
        const updateAvailable = fieldOf(message, "updateAvailable");
        return finish({
          kind: "open",
          socket,
          port,
          ...(typeof updateAvailable === "boolean" ? { updateAvailable } : {}),
        });
      }
      const serverNonce = fieldOf(message, "nonce");
      if (challenged || type !== "challenge" || typeof serverNonce !== "string") {
        return finish({ kind: "failed" });
      }
      challenged = true;
      const nonce = randomNonce();
      void Promise.all([
        proof(secretOrKey, "extension", port, serverNonce),
        proof(secretOrKey, "server", port, nonce),
      ])
        .then(([mine, theirs]) => {
          if (done) return;
          expectedServerProof = theirs;
          const hello: ExtensionToServer = {
            type: "hello",
            proof: mine,
            nonce,
            version: extensionVersion(),
            bundleHash:
              typeof __AMBLY_EXT_BUILD_HASH__ === "string" ? __AMBLY_EXT_BUILD_HASH__ : "dev",
          };
          try {
            socket.send(JSON.stringify(hello));
          } catch {
            finish({ kind: "failed" });
          }
        })
        .catch(() => finish({ kind: "failed" }));
    };
  });

// Only pre-proof challenged 4003 reports an in-memory rejection; pre-proof closes never persist revocation.
const isProofRejectedClose = (result: HandshakeResult): boolean =>
  result.kind === "closed" && result.challenged && result.code === CLOSE_PROOF_REJECTED;

const isValidPort = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= FIRST_PORT && value <= LAST_PORT;

export interface ConnectionHandlers {
  readonly opened: (send: (message: ExtensionToServer) => void) => void;
  readonly message: (message: ServerToExtension) => void;
  readonly closed: () => void;
  readonly status: (status: ConnectionStatus) => void;
  readonly updateAvailable?: (available: boolean) => void;
}

export interface ConnectionOptions {
  readonly createSocket?: (url: string) => WebSocket;
  readonly lastPortTimeoutMs?: number;
  readonly handshakeTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly fastRetryDelaysMs?: ReadonlyArray<number>;
}

/** Durable state (secret, lastPort, backoff, revoked) lives in chrome.storage.local so a restarted worker resumes it. */
export const createConnection = (handlers: ConnectionHandlers, options: ConnectionOptions = {}) => {
  const createSocket = options.createSocket ?? ((url: string) => new WebSocket(url));
  const lastPortTimeoutMs = options.lastPortTimeoutMs ?? LAST_PORT_TIMEOUT_MS;
  const handshakeTimeoutMs = options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
  const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  const fastRetryDelaysMs = options.fastRetryDelaysMs ?? FAST_RETRY_DELAYS_MS;

  let socket: WebSocket | undefined;
  let generation = 0;
  let scanning: number | undefined;
  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;
  let fastRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempts = 0;
  let fastRetryIndex = 0;

  const clearPongTimer = () => {
    if (pongTimer !== undefined) {
      clearTimeout(pongTimer);
      pongTimer = undefined;
    }
  };

  const clearHeartbeat = () => {
    if (pingTimer !== undefined) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
    clearPongTimer();
  };

  const clearFastRetry = () => {
    if (fastRetryTimer !== undefined) {
      clearTimeout(fastRetryTimer);
      fastRetryTimer = undefined;
    }
  };

  const scheduleReconnectAlarm = (attempts: number) => {
    const backoffMinutes = Math.min(
      RECONNECT_MAX_MINUTES,
      RECONNECT_MIN_MINUTES * 2 ** Math.min(Math.max(0, attempts), 2),
    );
    return chrome.alarms.create(RECONNECT_ALARM, {
      delayInMinutes: backoffMinutes,
      periodInMinutes: backoffMinutes,
    });
  };

  const scheduleFastRetry = (scanGen: number) => {
    clearFastRetry();
    const delay = fastRetryDelaysMs[fastRetryIndex];
    if (delay === undefined) return;
    fastRetryIndex++;
    fastRetryTimer = setTimeout(() => {
      fastRetryTimer = undefined;
      if (generation === scanGen && !socket) void connect(false);
    }, delay);
  };

  const safeSend = (target: WebSocket, message: ExtensionToServer): boolean => {
    if (socket !== target || target.readyState !== WS_OPEN) return false;
    try {
      target.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  };

  /** Persists durable revocation only when an authenticated server closes with CLOSE_REVOKED (4002). */
  const persistRevoked = async () => {
    clearFastRetry();
    clearHeartbeat();
    await chrome.storage.local.set({ revoked: true });
    await chrome.alarms.clear(RECONNECT_ALARM);
    handlers.status("revoked");
  };

  const serverClosed = async (code: number, immediateReconnect = false) => {
    clearHeartbeat();
    socket = undefined;
    handlers.closed();
    if (code === CLOSE_REVOKED) return persistRevoked();
    if (code === CLOSE_REPLACED) {
      clearFastRetry();
      await chrome.storage.local.set({ backoffUntil: Date.now() + REPLACED_BACKOFF_MS });
      handlers.status("replaced");
      await scheduleReconnectAlarm(2);
      return;
    }
    reconnectAttempts = 0;
    fastRetryIndex = 0;
    handlers.status("disconnected");
    await scheduleReconnectAlarm(0);
    if (immediateReconnect) {
      void connect(false);
    } else {
      scheduleFastRetry(generation);
    }
  };

  const dropStaleSocket = (stale: WebSocket) => {
    if (socket !== stale) return;
    stale.onmessage = null;
    stale.onclose = null;
    safeClose(stale);
    void serverClosed(1006, true);
  };

  const adopt = (
    open: WebSocket,
    port: number,
    updateAvailable: boolean,
    previousLastPort: number | undefined,
  ) => {
    clearFastRetry();
    clearHeartbeat();
    reconnectAttempts = 0;
    fastRetryIndex = 0;
    socket = open;
    void chrome.alarms.clear(RECONNECT_ALARM);
    if (port !== previousLastPort) {
      void chrome.storage.local.set({ lastPort: port });
    }

    open.onmessage = (event) => {
      const parsed = parseServerMessage(parseJson(event.data));
      if (!parsed) return;
      if (parsed.type === "pong") clearPongTimer();
      if (parsed.type === "serverState") {
        handlers.updateAvailable?.(parsed.updateAvailable);
      }
      handlers.message(parsed);
    };
    open.onclose = (event) => {
      if (socket === open) void serverClosed(event.code);
    };

    pingTimer = setInterval(() => {
      if (socket !== open) {
        clearHeartbeat();
        return;
      }
      if (!safeSend(open, { type: "ping", ts: Date.now() })) {
        dropStaleSocket(open);
        return;
      }
      clearPongTimer();
      pongTimer = setTimeout(() => dropStaleSocket(open), pongTimeoutMs);
    }, pingIntervalMs);

    handlers.updateAvailable?.(updateAvailable);
    handlers.status("connected");
    handlers.opened((message) => {
      void safeSend(open, message);
    });
  };

  const probeSingle = async (
    port: number,
    key: CryptoKey,
    timeoutMs: number,
  ): Promise<HandshakeResult> => {
    let ws: WebSocket;
    try {
      ws = createSocket(`ws://127.0.0.1:${port}${ROUTE}`);
    } catch {
      return { kind: "failed" };
    }
    return handshake(ws, port, key, timeoutMs);
  };

  const probeWave = (
    ports: ReadonlyArray<number>,
    key: CryptoKey,
  ): Promise<
    | {
        readonly kind: "open";
        readonly socket: WebSocket;
        readonly port: number;
        readonly updateAvailable?: boolean;
      }
    | { readonly kind: "none"; readonly rejected: boolean }
  > =>
    new Promise((resolve) => {
      if (ports.length === 0) return resolve({ kind: "none", rejected: false });
      const controller = new AbortController();
      let settled = false;
      let remaining = ports.length;
      let rejected = false;

      const finishNoneIfDone = () => {
        remaining--;
        if (!settled && remaining === 0) {
          settled = true;
          resolve({ kind: "none", rejected });
        }
      };

      for (const port of ports) {
        let ws: WebSocket;
        try {
          ws = createSocket(`ws://127.0.0.1:${port}${ROUTE}`);
        } catch {
          finishNoneIfDone();
          continue;
        }
        void handshake(ws, port, key, handshakeTimeoutMs, controller.signal).then((result) => {
          if (settled) {
            if (result.kind === "open") safeClose(result.socket);
            return;
          }
          if (result.kind === "open") {
            settled = true;
            controller.abort();
            resolve(result);
            return;
          }
          if (isProofRejectedClose(result)) rejected = true;
          finishNoneIfDone();
        });
      }
    });

  const connect = async (announce: boolean) => {
    if (socket || scanning === generation) return;
    const scan = (scanning = generation);
    try {
      const stored = await chrome.storage.local.get([
        "pairingSecret",
        "revoked",
        "backoffUntil",
        "lastPort",
      ]);
      if (scan !== generation) return;
      const secret =
        typeof stored.pairingSecret === "string"
          ? decodePairingCode(stored.pairingSecret)
          : undefined;
      if (!secret || stored.revoked === true) {
        clearFastRetry();
        await chrome.alarms.clear(RECONNECT_ALARM);
        return handlers.status(secret ? "revoked" : "unpaired");
      }
      if (typeof stored.backoffUntil === "number" && Date.now() < stored.backoffUntil) {
        await scheduleReconnectAlarm(2);
        return handlers.status("replaced");
      }
      if (announce) handlers.status("connecting");

      const key = await importHmacKey(secret);
      if (scan !== generation) return;

      let rejected = false;
      const lastPort = isValidPort(stored.lastPort) ? stored.lastPort : undefined;

      if (lastPort !== undefined) {
        const result = await probeSingle(lastPort, key, lastPortTimeoutMs);
        if (scan !== generation) {
          if (result.kind === "open") safeClose(result.socket);
          return;
        }
        if (result.kind === "open") {
          return adopt(result.socket, result.port, result.updateAvailable === true, lastPort);
        }
        if (isProofRejectedClose(result)) rejected = true;
      }

      const remainingPorts: number[] = [];
      for (let port = FIRST_PORT; port <= LAST_PORT; port++) {
        if (port !== lastPort) remainingPorts.push(port);
      }

      const waveResult = await probeWave(remainingPorts, key);
      if (scan !== generation) {
        if (waveResult.kind === "open") safeClose(waveResult.socket);
        return;
      }
      if (waveResult.kind === "open") {
        return adopt(
          waveResult.socket,
          waveResult.port,
          waveResult.updateAvailable === true,
          lastPort,
        );
      }
      if (waveResult.rejected) rejected = true;

      // Never persist revocation from an unauthenticated handshake; a local port squatter could forge 4003.
      if (rejected) {
        handlers.status("revoked");
        await scheduleReconnectAlarm(reconnectAttempts);
        reconnectAttempts++;
        return;
      }

      handlers.status("disconnected");
      await scheduleReconnectAlarm(reconnectAttempts);
      reconnectAttempts++;
      scheduleFastRetry(scan);
    } finally {
      if (scanning === scan) scanning = undefined;
    }
  };

  /** The pairing code was saved or cleared: drop the socket and start over with the new state. */
  const restart = async () => {
    generation++;
    clearFastRetry();
    clearHeartbeat();
    reconnectAttempts = 0;
    fastRetryIndex = 0;
    const current = socket;
    socket = undefined;
    if (current) {
      current.onmessage = null;
      current.onclose = null;
      safeClose(current);
      handlers.closed();
    }
    await chrome.storage.local.remove(["revoked", "backoffUntil"]);
    await connect(true);
  };

  const dispose = () => {
    generation++;
    clearFastRetry();
    clearHeartbeat();
    const current = socket;
    socket = undefined;
    if (current) {
      current.onmessage = null;
      current.onclose = null;
      safeClose(current);
    }
  };

  return { connect, restart, dispose };
};
