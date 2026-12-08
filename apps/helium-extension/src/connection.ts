import type {
  ExtensionToServer,
  ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import { decodePairingCode, proof, randomNonce } from "./proof.ts";

// Copies of contracts values (importing them would bundle Effect); connection.test.ts keeps them equal.
export const FIRST_PORT = 3773;
export const LAST_PORT = 3793;
export const ROUTE = "/api/browser-extension";
export const CLOSE_REPLACED = 4001;
export const CLOSE_REVOKED = 4002;
/** WebSocket policy violation: an Ambly server answered but refused the pairing proof. */
const CLOSE_PROOF_REJECTED = 1008;

export const RECONNECT_ALARM = "reconnect";
const RECONNECT_PERIOD_MINUTES = 0.5;
const REPLACED_BACKOFF_MS = 5 * 60_000;
const HANDSHAKE_TIMEOUT_MS = 5_000;

export type ConnectionStatus =
  | "unpaired"
  | "connecting"
  | "connected"
  | "disconnected"
  | "replaced"
  | "revoked";

export type HandshakeResult =
  | { readonly kind: "open"; readonly socket: WebSocket }
  | { readonly kind: "closed"; readonly code: number }
  | { readonly kind: "failed" };

export const parseJson = (text: unknown): unknown => {
  try {
    return JSON.parse(String(text));
  } catch {
    return undefined;
  }
};

const fieldOf = (message: unknown, key: string): unknown =>
  typeof message === "object" && message !== null ? Reflect.get(message, key) : undefined;

/** Resolves `open` only once the server proved the secret for this port; any other frame fails. */
export const handshake = (
  socket: WebSocket,
  port: number,
  secret: Uint8Array,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
): Promise<HandshakeResult> =>
  new Promise((resolve) => {
    let done = false;
    let challenged = false;
    let expectedServerProof: string | undefined;
    const finish = (result: HandshakeResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.onmessage = null;
      socket.onclose = null;
      if (result.kind === "failed") socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: "failed" }), timeoutMs);
    socket.onclose = (event) => finish({ kind: "closed", code: event.code });
    socket.onmessage = (event) => {
      const message = parseJson(event.data);
      const type = fieldOf(message, "type");
      if (expectedServerProof !== undefined) {
        const valid = type === "serverProof" && fieldOf(message, "proof") === expectedServerProof;
        return finish(valid ? { kind: "open", socket } : { kind: "failed" });
      }
      const serverNonce = fieldOf(message, "nonce");
      if (challenged || type !== "challenge" || typeof serverNonce !== "string") {
        return finish({ kind: "failed" });
      }
      challenged = true;
      const nonce = randomNonce();
      void Promise.all([
        proof(secret, "extension", port, serverNonce),
        proof(secret, "server", port, nonce),
      ]).then(([mine, theirs]) => {
        if (done) return;
        expectedServerProof = theirs;
        const hello: ExtensionToServer = { type: "hello", proof: mine, nonce };
        socket.send(JSON.stringify(hello));
      });
    };
  });

export interface ConnectionHandlers {
  readonly opened: (send: (message: ExtensionToServer) => void) => void;
  readonly message: (message: ServerToExtension) => void;
  readonly closed: () => void;
  readonly status: (status: ConnectionStatus) => void;
}

/** Durable state (secret, backoff, revoked) lives in chrome.storage.local so a restarted worker resumes it. */
export const createConnection = (handlers: ConnectionHandlers) => {
  let socket: WebSocket | undefined;
  let generation = 0;
  let scanning: number | undefined;

  const keepRetrying = () =>
    chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: RECONNECT_PERIOD_MINUTES });

  /** Stops scanning until a new code is saved, since retrying the same code cannot succeed. */
  const codeRejected = async () => {
    await chrome.storage.local.set({ revoked: true });
    await chrome.alarms.clear(RECONNECT_ALARM);
    handlers.status("revoked");
  };

  const serverClosed = async (code: number) => {
    socket = undefined;
    handlers.closed();
    if (code === CLOSE_REVOKED) return codeRejected();
    if (code === CLOSE_REPLACED) {
      await chrome.storage.local.set({ backoffUntil: Date.now() + REPLACED_BACKOFF_MS });
    }
    handlers.status(code === CLOSE_REPLACED ? "replaced" : "disconnected");
    await keepRetrying();
  };

  const adopt = (open: WebSocket) => {
    socket = open;
    open.onmessage = (event) => {
      const message = parseJson(event.data);
      if (typeof fieldOf(message, "type") === "string") {
        handlers.message(message as ServerToExtension);
      }
    };
    open.onclose = (event) => {
      if (socket === open) void serverClosed(event.code);
    };
    handlers.status("connected");
    handlers.opened((message) => {
      if (socket === open) open.send(JSON.stringify(message));
    });
  };

  const connect = async (announce: boolean) => {
    if (socket || scanning === generation) return;
    const scan = (scanning = generation);
    try {
      const stored = await chrome.storage.local.get(["pairingSecret", "revoked", "backoffUntil"]);
      if (scan !== generation) return;
      const secret =
        typeof stored.pairingSecret === "string"
          ? decodePairingCode(stored.pairingSecret)
          : undefined;
      if (!secret || stored.revoked === true) {
        await chrome.alarms.clear(RECONNECT_ALARM);
        return handlers.status(secret ? "revoked" : "unpaired");
      }
      await keepRetrying();
      if (typeof stored.backoffUntil === "number" && Date.now() < stored.backoffUntil) {
        return handlers.status("replaced");
      }
      if (announce) handlers.status("connecting");
      let rejected = false;
      for (let port = FIRST_PORT; port <= LAST_PORT; port++) {
        const result = await handshake(
          new WebSocket(`ws://127.0.0.1:${port}${ROUTE}`),
          port,
          secret,
        );
        if (scan !== generation) {
          if (result.kind === "open") result.socket.close();
          return;
        }
        if (result.kind === "open") return adopt(result.socket);
        if (result.kind === "closed" && result.code === CLOSE_PROOF_REJECTED) rejected = true;
      }
      // Keep scanning past a rejection: another Ambly on a later port may hold this code.
      if (rejected) return codeRejected();
      handlers.status("disconnected");
    } finally {
      if (scanning === scan) scanning = undefined;
    }
  };

  /** The pairing code was saved or cleared: drop the socket and start over with the new state. */
  const restart = async () => {
    generation++;
    const current = socket;
    socket = undefined;
    if (current) {
      current.onmessage = null;
      current.onclose = null;
      current.close();
      handlers.closed();
    }
    await chrome.storage.local.remove(["revoked", "backoffUntil"]);
    await connect(true);
  };

  return { connect, restart };
};
