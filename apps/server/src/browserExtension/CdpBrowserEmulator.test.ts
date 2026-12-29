import { assert, it } from "@effect/vitest";
import type { ServerToExtension } from "@t3tools/contracts/browserExtension";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { describe } from "vite-plus/test";

import * as BrowserExtensionHub from "./BrowserExtensionHub.ts";

interface Frame {
  readonly id?: number;
  readonly method?: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const TAB = { tabId: 5, url: "https://example.com/", title: "Ex" };
const TARGET_INFO = {
  targetId: "tab-5",
  type: "page",
  title: "Ex",
  url: "https://example.com/",
  attached: true,
  canAccessOpener: false,
};

const fakeExtension = Effect.gen(function* () {
  const hub = yield* BrowserExtensionHub.BrowserExtensionHub;
  const sent = yield* Queue.unbounded<ServerToExtension>();
  const scope = yield* Scope.make();
  const link = yield* hub
    .attachExtension((message) => Queue.offer(sent, message).pipe(Effect.asVoid))
    .pipe(Scope.provide(scope));
  yield* link.receive({ type: "tabs", tabs: [TAB] });
  return { link, scope, next: Queue.take(sent) };
});

const fakeClient = Effect.gen(function* () {
  const hub = yield* BrowserExtensionHub.BrowserExtensionHub;
  const frames = yield* Queue.unbounded<string>();
  const scope = yield* Scope.make();
  const client = yield* hub
    .connectClient((raw) => Queue.offer(frames, raw).pipe(Effect.asVoid))
    .pipe(Scope.provide(scope));
  return {
    scope,
    send: (frame: Frame) => client.receive(JSON.stringify(frame)),
    next: Queue.take(frames).pipe(Effect.map((raw): Frame => JSON.parse(raw))),
  };
});

type FakeClient = Effect.Success<typeof fakeClient>;

const autoAttach = Effect.fn(function* (client: FakeClient, id: number) {
  yield* client.send({
    id,
    method: "Target.setAutoAttach",
    params: { autoAttach: true, flatten: true, waitForDebuggerOnStart: true },
  });
  const attached = yield* client.next;
  const sessionId = String(attached.params?.["sessionId"]);
  assert.deepStrictEqual(attached, {
    method: "Target.attachedToTarget",
    params: { sessionId, targetInfo: TARGET_INFO, waitingForDebugger: false },
  });
  assert.deepStrictEqual(yield* client.next, { id, result: {} });
  return sessionId;
});

const discoverAndAttach = Effect.fn(function* (client: FakeClient) {
  yield* client.send({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } });
  assert.deepStrictEqual(yield* client.next, {
    method: "Target.targetCreated",
    params: { targetInfo: TARGET_INFO },
  });
  assert.deepStrictEqual(yield* client.next, { id: 1, result: {} });
  return yield* autoAttach(client, 2);
});

const detachedAndDestroyed = (sessionId: string) => [
  { method: "Target.detachedFromTarget", params: { sessionId, targetId: "tab-5" } },
  { method: "Target.targetDestroyed", params: { targetId: "tab-5" } },
];

describe("BrowserExtensionHub", () => {
  it.effect("discovers grouped tabs and forwards page commands", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* autoAttach(client, 1);

      // Browser-wide cookie reads are refused here; the next extension frame shows it never left.
      yield* client.send({ id: 2, sessionId, method: "Network.getAllCookies" });
      assert.deepStrictEqual(yield* client.next, {
        id: 2,
        sessionId,
        error: { code: -32601, message: "Not allowed through the Ambly extension" },
      });

      yield* client.send({
        id: 3,
        sessionId,
        method: "Runtime.evaluate",
        params: { expression: "1 + 1" },
      });
      const forwarded = yield* extension.next;
      assert(forwarded.type === "cdp");
      assert.deepStrictEqual(forwarded, {
        type: "cdp",
        id: forwarded.id,
        tabId: 5,
        method: "Runtime.evaluate",
        params: { expression: "1 + 1" },
      });

      const result = { result: { type: "number", value: 2 } };
      yield* extension.link.receive({ type: "cdpResult", id: forwarded.id, result });
      assert.deepStrictEqual(yield* client.next, { id: 3, sessionId, result });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("keeps target discovery on a session inside the group", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* autoAttach(client, 1);

      yield* client.send({
        id: 2,
        sessionId,
        method: "Target.setDiscoverTargets",
        params: { discover: true },
      });
      assert.deepStrictEqual(yield* client.next, { id: 2, sessionId, result: {} });
      yield* client.send({
        id: 3,
        sessionId,
        method: "Target.getTargetInfo",
        params: { targetId: "B2C4E6" },
      });
      assert.deepStrictEqual(yield* client.next, {
        id: 3,
        sessionId,
        error: { code: -32602, message: "No target with given id found" },
      });

      const foreign = { targetInfo: { targetId: "B2C4E6", url: "https://bank.example/" } };
      yield* extension.link.receive({
        type: "cdpEvent",
        tabId: 5,
        method: "Target.targetCreated",
        params: foreign,
      });
      const event = { method: "Runtime.consoleAPICalled", params: { type: "log" } };
      yield* extension.link.receive({ type: "cdpEvent", tabId: 5, ...event });
      assert.deepStrictEqual(yield* client.next, { ...event, sessionId });

      // Neither target command left the server: the extension's first frame is this one.
      yield* client.send({ id: 4, sessionId, method: "Runtime.enable" });
      const forwarded = yield* extension.next;
      assert(forwarded.type === "cdp");
      assert.strictEqual(forwarded.method, "Runtime.enable");
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("fans events out to two clients and detaches independently", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const first = yield* fakeClient;
      const second = yield* fakeClient;
      const firstSession = yield* autoAttach(first, 1);
      const secondSession = yield* autoAttach(second, 1);
      assert.notStrictEqual(firstSession, secondSession);

      const event = { method: "Runtime.consoleAPICalled", params: { type: "log" } };
      yield* extension.link.receive({ type: "cdpEvent", tabId: 5, ...event });
      assert.deepStrictEqual(yield* first.next, { ...event, sessionId: firstSession });
      assert.deepStrictEqual(yield* second.next, { ...event, sessionId: secondSession });

      yield* first.send({
        id: 2,
        method: "Target.detachFromTarget",
        params: { sessionId: firstSession },
      });
      assert.deepStrictEqual(yield* first.next, {
        method: "Target.detachedFromTarget",
        params: { sessionId: firstSession, targetId: "tab-5" },
      });
      assert.deepStrictEqual(yield* first.next, { id: 2, result: {} });

      yield* extension.link.receive({ type: "cdpEvent", tabId: 5, ...event });
      assert.deepStrictEqual(yield* second.next, { ...event, sessionId: secondSession });
      // The detached client's next frame is this reply, so the event never reached it.
      yield* first.send({ id: 3, method: "Target.getBrowserContexts" });
      assert.deepStrictEqual(yield* first.next, { id: 3, result: { browserContextIds: [] } });

      // The second client still holds the tab, so its command is the extension's next frame.
      yield* second.send({ id: 2, sessionId: secondSession, method: "Runtime.enable" });
      const enable = yield* extension.next;
      assert(enable.type === "cdp");
      assert.strictEqual(enable.method, "Runtime.enable");

      yield* Scope.close(second.scope, Exit.void);
      assert.deepStrictEqual(yield* extension.next, { type: "releaseTab", tabId: 5 });
      yield* first.send({
        id: 4,
        method: "Target.activateTarget",
        params: { targetId: "tab-5" },
      });
      assert.deepStrictEqual(yield* extension.next, { type: "activateTab", tabId: 5 });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("tab leaving the group detaches it", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* discoverAndAttach(client);

      yield* extension.link.receive({ type: "tabRemoved", tabId: 5 });
      for (const frame of detachedAndDestroyed(sessionId)) {
        assert.deepStrictEqual(yield* client.next, frame);
      }

      yield* client.send({ id: 3, sessionId, method: "Runtime.evaluate" });
      assert.deepStrictEqual(yield* client.next, {
        id: 3,
        sessionId,
        error: { code: -32001, message: "Session with given id not found." },
      });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("extension disconnect fails pending commands", () =>
    Effect.gen(function* () {
      const hub = yield* BrowserExtensionHub.BrowserExtensionHub;
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* discoverAndAttach(client);

      yield* client.send({ id: 3, sessionId, method: "Page.navigate", params: { url: "a" } });
      assert.strictEqual((yield* extension.next).type, "cdp");
      yield* Scope.close(extension.scope, Exit.void);

      assert.deepStrictEqual(yield* client.next, {
        id: 3,
        sessionId,
        error: { code: -32000, message: "Browser extension disconnected." },
      });
      for (const frame of detachedAndDestroyed(sessionId)) {
        assert.deepStrictEqual(yield* client.next, frame);
      }
      assert.deepStrictEqual(yield* hub.status, { connected: false, tabCount: 0 });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );
});
