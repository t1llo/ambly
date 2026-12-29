import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  BROWSER_EXTENSION_CLOSE,
  BROWSER_EXTENSION_PORT_RANGE,
  BROWSER_EXTENSION_ROUTE,
  HELIUM_EXTENSION_PUBLIC_KEY,
  type ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import manifest from "../public/manifest.json" with { type: "json" };
import {
  CLOSE_PROOF_REJECTED,
  CLOSE_REPLACED,
  CLOSE_REVOKED,
  FIRST_PORT,
  LAST_PORT,
  RECONNECT_ALARM,
  ROUTE,
  createConnection,
  handshake,
  parseServerMessage,
  type ConnectionStatus,
} from "./connection.ts";
import { encodeBase64Url, importHmacKey, proof } from "./proof.ts";

const SECRET = new Uint8Array(32).fill(7);
const PAIRING_CODE = encodeBase64Url(SECRET);
const PORT = 3775;

type OutgoingMessage = Record<string, unknown>;

class FakeSocket {
  readonly url: string;
  readyState: number = WebSocket.OPEN;
  sent: OutgoingMessage[] = [];
  closed = false;
  #resolveHello: (hello: OutgoingMessage) => void = () => {};
  hello = new Promise<OutgoingMessage>((resolve) => {
    this.#resolveHello = resolve;
  });
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(url = `ws://127.0.0.1:${PORT}${ROUTE}`) {
    this.url = url;
  }

  send(data: string) {
    const message = JSON.parse(data) as OutgoingMessage;
    this.sent.push(message);
    if (message["type"] === "hello") this.#resolveHello(message);
  }

  close() {
    this.closed = true;
    this.readyState = WebSocket.CLOSED;
  }

  receive(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  serverClose(code: number) {
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

const installChromeMock = (initialLocal: Record<string, unknown> = {}) => {
  const localData: Record<string, unknown> = { ...initialLocal };
  const alarmCreate = vi.fn(async () => undefined);
  const alarmClear = vi.fn(async () => true);
  const storageSet = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(localData, items);
  });

  const mockChrome = {
    runtime: {
      getManifest: () => ({ version: "0.2.0", name: "Ambly" }),
    },
    storage: {
      local: {
        get: vi.fn(async (keys?: string | ReadonlyArray<string> | null) => {
          if (keys === undefined || keys === null) return { ...localData };
          const list = typeof keys === "string" ? [keys] : keys;
          const out: Record<string, unknown> = {};
          for (const key of list) {
            if (key in localData) out[key] = localData[key];
          }
          return out;
        }),
        set: storageSet,
        remove: vi.fn(async (keys: string | ReadonlyArray<string>) => {
          const list = typeof keys === "string" ? [keys] : keys;
          for (const key of list) delete localData[key];
        }),
        clear: vi.fn(async () => {
          for (const key of Object.keys(localData)) delete localData[key];
        }),
      },
    },
    alarms: {
      create: alarmCreate,
      clear: alarmClear,
    },
  };

  vi.stubGlobal("chrome", mockChrome);
  return { localData, alarmCreate, alarmClear, storageSet };
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("copies the contract constants the bundle cannot import", () => {
  expect(manifest.key).toBe(HELIUM_EXTENSION_PUBLIC_KEY);
  expect({ first: FIRST_PORT, last: LAST_PORT }).toEqual(BROWSER_EXTENSION_PORT_RANGE);
  expect(ROUTE).toBe(BROWSER_EXTENSION_ROUTE);
  expect([CLOSE_REPLACED, CLOSE_REVOKED, CLOSE_PROOF_REJECTED]).toEqual([
    BROWSER_EXTENSION_CLOSE.replaced.code,
    BROWSER_EXTENSION_CLOSE.revoked.code,
    BROWSER_EXTENSION_CLOSE.proofRejected.code,
  ]);
});

it("opens only after the server proves the same secret on the dialled port and supports pre-imported CryptoKey", async () => {
  const key = await importHmacKey(SECRET);
  const socket = new FakeSocket();
  const result = handshake(socket as unknown as WebSocket, PORT, key);
  socket.receive({ type: "challenge", nonce: "server-nonce" });
  const hello = await socket.hello;
  expect(hello["type"]).toBe("hello");
  expect(hello["proof"]).toBe(await proof(SECRET, "extension", PORT, "server-nonce"));
  expect(typeof hello["version"]).toBe("string");
  expect(typeof hello["bundleHash"]).toBe("string");
  socket.receive({
    type: "serverProof",
    proof: await proof(SECRET, "server", PORT, String(hello["nonce"])),
    updateAvailable: true,
  });
  expect(await result).toEqual({ kind: "open", socket, port: PORT, updateAvailable: true });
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
    proof: await proof(SECRET, "server", PORT + 1, String(hello["nonce"])),
  });
  expect(await forged).toEqual({ kind: "failed" });
  expect(squatter.closed).toBe(true);

  const eager = new FakeSocket();
  const early = handshake(eager as unknown as WebSocket, PORT, SECRET);
  eager.receive({ type: "cdp", id: 1, tabId: 1, method: "Page.navigate" });
  expect(await early).toEqual({ kind: "failed" });
  expect(eager.sent).toEqual([]);

  const unchallengedClose = new FakeSocket();
  const closedEarly = handshake(unchallengedClose as unknown as WebSocket, PORT, SECRET);
  unchallengedClose.serverClose(CLOSE_PROOF_REJECTED);
  expect(await closedEarly).toEqual({
    kind: "closed",
    code: CLOSE_PROOF_REJECTED,
    challenged: false,
  });

  const challengedClose = new FakeSocket();
  const rejected = handshake(challengedClose as unknown as WebSocket, PORT, SECRET);
  challengedClose.receive({ type: "challenge", nonce: "n2" });
  await challengedClose.hello;
  challengedClose.serverClose(CLOSE_PROOF_REJECTED);
  expect(await rejected).toEqual({
    kind: "closed",
    code: CLOSE_PROOF_REJECTED,
    challenged: true,
  });
});

it("validates ServerToExtension frames strictly including v2.1 messages and rejects malformed frames", () => {
  expect(parseServerMessage({ type: "pong", ts: 123 })).toEqual({ type: "pong", ts: 123 });
  expect(parseServerMessage({ type: "pong", ts: "bad" })).toBeUndefined();
  expect(parseServerMessage({ type: "serverState", updateAvailable: true })).toEqual({
    type: "serverState",
    updateAvailable: true,
  });
  expect(parseServerMessage({ type: "serverState", updateAvailable: "yes" })).toBeUndefined();
  expect(parseServerMessage({ type: "setPaused", paused: true })).toEqual({
    type: "setPaused",
    paused: true,
  });
  expect(parseServerMessage({ type: "setPaused", paused: 1 })).toBeUndefined();
  expect(parseServerMessage({ type: "unshareTab", requestId: "r1", tabId: 9 })).toEqual({
    type: "unshareTab",
    requestId: "r1",
    tabId: 9,
  });
  expect(parseServerMessage({ type: "unshareTab", tabId: "9" })).toBeUndefined();
  expect(
    parseServerMessage({
      type: "createTabs",
      requestId: "ct1",
      urls: ["https://a.example/", "https://b.example/"],
      active: false,
      waitUntil: "domcontentloaded",
      timeoutMs: 8000,
    }),
  ).toEqual({
    type: "createTabs",
    requestId: "ct1",
    urls: ["https://a.example/", "https://b.example/"],
    active: false,
    waitUntil: "domcontentloaded",
    timeoutMs: 8000,
  });
  expect(
    parseServerMessage({
      type: "createTabs",
      requestId: "ct2",
      urls: ["https://a.example/"],
      waitUntil: "networkidle",
    }),
  ).toBeUndefined();
  expect(parseServerMessage({ type: "closeTabs", requestId: "cl1", tabIds: [10, 11] })).toEqual({
    type: "closeTabs",
    requestId: "cl1",
    tabIds: [10, 11],
  });
  expect(
    parseServerMessage({ type: "closeTabs", requestId: "cl2", tabIds: [10, "11"] }),
  ).toBeUndefined();
  expect(
    parseServerMessage({
      type: "action",
      id: 1,
      tabId: 5,
      action: "snapshot",
      params: { interactive: true },
    }),
  ).toEqual({
    type: "action",
    id: 1,
    tabId: 5,
    action: "snapshot",
    params: { interactive: true },
  });
  expect(parseServerMessage({ type: "action", id: "1", action: "snapshot" })).toBeUndefined();
  expect(
    parseServerMessage({ type: "action", id: 1, action: "snapshot", params: [] }),
  ).toBeUndefined();
  expect(parseServerMessage({ type: "setTabWatching", tabId: 1, watching: true })).toEqual({
    type: "setTabWatching",
    tabId: 1,
    watching: true,
  });
  expect(parseServerMessage({ type: "setTabWatching", tabId: 1, watching: "yes" })).toBeUndefined();
  expect(parseServerMessage({ type: "reloadExtension" })).toEqual({ type: "reloadExtension" });
  expect(parseServerMessage({ type: "unknown" })).toBeUndefined();
  expect(parseServerMessage(null)).toBeUndefined();
});

describe("createConnection", () => {
  it("probes lastPort first, clears RECONNECT_ALARM, skips redundant lastPort write, and propagates updateAvailable", async () => {
    const { localData, alarmClear, storageSet } = installChromeMock({
      pairingSecret: PAIRING_CODE,
      lastPort: 3782,
    });
    const dialedPorts: number[] = [];
    const statuses: ConnectionStatus[] = [];
    const received: ServerToExtension[] = [];
    const updates: boolean[] = [];
    let liveSocket: FakeSocket | undefined;

    const conn = createConnection(
      {
        opened: () => {},
        message: (msg) => received.push(msg),
        closed: () => {},
        status: (s) => statuses.push(s),
        updateAvailable: (available) => updates.push(available),
      },
      {
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const port = Number(new URL(url).port);
          dialedPorts.push(port);
          const ws = new FakeSocket(url);
          liveSocket = ws;
          queueMicrotask(() => {
            ws.receive({ type: "challenge", nonce: "srv-nonce" });
            void ws.hello.then(async (hello) => {
              ws.receive({
                type: "serverProof",
                proof: await proof(SECRET, "server", port, String(hello["nonce"])),
                updateAvailable: true,
              });
            });
          });
          return ws as unknown as WebSocket;
        },
      },
    );

    await conn.connect(true);
    expect(dialedPorts).toEqual([3782]);
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(alarmClear).toHaveBeenCalledWith(RECONNECT_ALARM);
    expect(localData["lastPort"]).toBe(3782);
    expect(storageSet).not.toHaveBeenCalled();
    expect(updates).toEqual([true]);

    liveSocket?.receive({ type: "serverState", updateAvailable: false });
    expect(updates).toEqual([true, false]);
    expect(received).toContainEqual({ type: "serverState", updateAvailable: false });
    conn.dispose();
  });

  it("scans all 20 remaining ports in 1 single parallel wave and aborts sibling sockets when one opens", async () => {
    const { localData, storageSet } = installChromeMock({
      pairingSecret: PAIRING_CODE,
      lastPort: 3773,
    });
    const socketsByPort = new Map<number, FakeSocket>();
    const dialOrder: number[] = [];
    const statuses: ConnectionStatus[] = [];

    const conn = createConnection(
      {
        opened: () => {},
        message: () => {},
        closed: () => {},
        status: (s) => statuses.push(s),
      },
      {
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const port = Number(new URL(url).port);
          dialOrder.push(port);
          const ws = new FakeSocket(url);
          socketsByPort.set(port, ws);
          if (port === 3773) {
            queueMicrotask(() => ws.serverClose(1006));
          } else if (port === 3791) {
            queueMicrotask(() => {
              ws.receive({ type: "challenge", nonce: "wave-nonce" });
              void ws.hello.then(async (hello) => {
                ws.receive({
                  type: "serverProof",
                  proof: await proof(SECRET, "server", port, String(hello["nonce"])),
                });
              });
            });
          }
          // All sibling ports stay silent until aborted by winner 3791 in the same single wave.
          return ws as unknown as WebSocket;
        },
      },
    );

    await conn.connect(true);
    expect(statuses).toEqual(["connecting", "connected"]);
    expect(localData["lastPort"]).toBe(3791);
    expect(storageSet).toHaveBeenCalledWith({ lastPort: 3791 });
    // Probed lastPort (3773) first, then all 20 remaining ports (3774..3793) in 1 single wave.
    const expectedPorts = [3773];
    for (let p = 3774; p <= 3793; p++) expectedPorts.push(p);
    expect(dialOrder).toEqual(expectedPorts);
    expect(socketsByPort.get(3791)?.closed).toBe(false);
    for (let sibling = 3774; sibling <= 3793; sibling++) {
      if (sibling === 3791) continue;
      expect(socketsByPort.get(sibling)?.closed, `port ${sibling} should be aborted`).toBe(true);
    }
    conn.dispose();
  });

  it("never persists revoked:true from a pre-proof 4003/4002 port squatter, and only persists revoked:true on authenticated 4002", async () => {
    // 1) Pre-proof challenged 4003 from a port squatter shows in-memory "revoked" + schedules alarm, never persists revoked.
    const squatter4003 = installChromeMock({ pairingSecret: PAIRING_CODE });
    const statuses4003: ConnectionStatus[] = [];
    const conn4003 = createConnection(
      {
        opened: () => {},
        message: () => {},
        closed: () => {},
        status: (s) => statuses4003.push(s),
      },
      {
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const port = Number(new URL(url).port);
          const ws = new FakeSocket(url);
          queueMicrotask(() => {
            if (port === 3773) {
              ws.receive({ type: "challenge", nonce: "n" });
              void ws.hello.then(() => ws.serverClose(CLOSE_PROOF_REJECTED));
            } else {
              ws.serverClose(1006);
            }
          });
          return ws as unknown as WebSocket;
        },
      },
    );
    await conn4003.connect(true);
    expect(statuses4003.at(-1)).toBe("revoked");
    expect(squatter4003.localData["revoked"]).toBeUndefined();
    expect(squatter4003.alarmCreate).toHaveBeenCalledWith(RECONNECT_ALARM, expect.any(Object));
    conn4003.dispose();

    // 2) Pre-proof 4002 from a port squatter never persists revoked either.
    const squatter4002 = installChromeMock({ pairingSecret: PAIRING_CODE });
    const statuses4002: ConnectionStatus[] = [];
    const conn4002 = createConnection(
      {
        opened: () => {},
        message: () => {},
        closed: () => {},
        status: (s) => statuses4002.push(s),
      },
      {
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const ws = new FakeSocket(url);
          queueMicrotask(() => {
            ws.receive({ type: "challenge", nonce: "n" });
            void ws.hello.then(() => ws.serverClose(CLOSE_REVOKED));
          });
          return ws as unknown as WebSocket;
        },
      },
    );
    await conn4002.connect(true);
    expect(statuses4002.at(-1)).toBe("disconnected");
    expect(squatter4002.localData["revoked"]).toBeUndefined();
    conn4002.dispose();

    // 3) Authenticated socket closed with CLOSE_REVOKED (4002) DOES persist revoked:true and clears alarm.
    const authed = installChromeMock({ pairingSecret: PAIRING_CODE, lastPort: 3773 });
    const authedStatuses: ConnectionStatus[] = [];
    let liveSocket: FakeSocket | undefined;
    const connAuthed = createConnection(
      {
        opened: () => {},
        message: () => {},
        closed: () => {},
        status: (s) => authedStatuses.push(s),
      },
      {
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const ws = new FakeSocket(url);
          liveSocket = ws;
          queueMicrotask(() => {
            ws.receive({ type: "challenge", nonce: "n-auth" });
            void ws.hello.then(async (hello) => {
              ws.receive({
                type: "serverProof",
                proof: await proof(SECRET, "server", 3773, String(hello["nonce"])),
              });
            });
          });
          return ws as unknown as WebSocket;
        },
      },
    );
    await connAuthed.connect(true);
    expect(authedStatuses.at(-1)).toBe("connected");
    liveSocket?.serverClose(CLOSE_REVOKED);
    await Promise.resolve();
    await Promise.resolve();
    expect(authedStatuses.at(-1)).toBe("revoked");
    expect(authed.localData["revoked"]).toBe(true);
    expect(authed.alarmClear).toHaveBeenCalledWith(RECONNECT_ALARM);
    connAuthed.dispose();
  });

  it("closes a stale socket when pong does not arrive within timeout", async () => {
    vi.useFakeTimers();
    installChromeMock({ pairingSecret: PAIRING_CODE, lastPort: 3773 });
    let activeSocket: FakeSocket | undefined;
    let closedCount = 0;

    const conn = createConnection(
      {
        opened: () => {},
        message: () => {},
        closed: () => {
          closedCount++;
        },
        status: () => {},
      },
      {
        pingIntervalMs: 1_000,
        pongTimeoutMs: 300,
        fastRetryDelaysMs: [],
        createSocket: (url) => {
          const ws = new FakeSocket(url);
          if (!activeSocket) {
            activeSocket = ws;
            queueMicrotask(() => {
              ws.receive({ type: "challenge", nonce: "n" });
              void ws.hello.then(async (hello) => {
                ws.receive({
                  type: "serverProof",
                  proof: await proof(SECRET, "server", 3773, String(hello["nonce"])),
                });
              });
            });
          } else {
            queueMicrotask(() => ws.serverClose(1006));
          }
          return ws as unknown as WebSocket;
        },
      },
    );

    await conn.connect(true);
    expect(activeSocket).toBeDefined();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(activeSocket?.sent.some((m) => m["type"] === "ping")).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    expect(activeSocket?.closed).toBe(true);
    expect(closedCount).toBe(1);
    conn.dispose();
  });
});
