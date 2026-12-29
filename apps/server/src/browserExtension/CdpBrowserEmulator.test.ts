import { assert, it } from "@effect/vitest";
import type { ServerToExtension } from "@t3tools/contracts/browserExtension";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import { describe } from "vite-plus/test";

import * as BrowserExtensionHub from "./BrowserExtensionHub.ts";
import { CdpBrowserEmulator } from "./CdpBrowserEmulator.ts";

interface Frame {
  readonly id?: number;
  readonly method?: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

const TAB = { tabId: 5, url: "https://example.com/", title: "Ex" };
const targetInfoOf = (attached: boolean) => ({
  targetId: "tab-5",
  type: "page",
  title: "Ex",
  url: "https://example.com/",
  attached,
  canAccessOpener: false,
});

const NOT_ALLOWED_ERROR = { code: -32601, message: "Not allowed through the Ambly extension" };
const NO_TARGET_ERROR = { code: -32602, message: "No target with given id found" };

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
    params: { sessionId, targetInfo: targetInfoOf(true), waitingForDebugger: false },
  });
  assert.deepStrictEqual(yield* client.next, { id, result: {} });
  return sessionId;
});

const discoverAndAttach = Effect.fn(function* (client: FakeClient) {
  yield* client.send({ id: 1, method: "Target.setDiscoverTargets", params: { discover: true } });
  assert.deepStrictEqual(yield* client.next, {
    method: "Target.targetCreated",
    params: { targetInfo: targetInfoOf(false) },
  });
  assert.deepStrictEqual(yield* client.next, { id: 1, result: {} });
  return yield* autoAttach(client, 2);
});

const detachedAndDestroyed = (sessionId: string) => [
  { method: "Target.detachedFromTarget", params: { sessionId, targetId: "tab-5" } },
  { method: "Target.targetDestroyed", params: { targetId: "tab-5" } },
];

describe("BrowserExtensionHub", () => {
  it.effect("discovers grouped tabs, toggles tab watching, and forwards page commands", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* autoAttach(client, 1);

      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });

      // Browser-wide cookie reads are refused here; the next extension frame shows it never left.
      yield* client.send({ id: 2, sessionId, method: "Network.getAllCookies" });
      assert.deepStrictEqual(yield* client.next, {
        id: 2,
        sessionId,
        error: NOT_ALLOWED_ERROR,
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
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });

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
        error: NO_TARGET_ERROR,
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

      // Neither target command left the server: the extension's next frame is Runtime.enable.
      yield* client.send({ id: 4, sessionId, method: "Runtime.enable" });
      const forwarded = yield* extension.next;
      assert(forwarded.type === "cdp");
      assert.strictEqual(forwarded.method, "Runtime.enable");
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect(
    "fans events out to two clients, retains watching on 0<->1 only, and awaits activate/close",
    () =>
      Effect.gen(function* () {
        const extension = yield* fakeExtension;
        const first = yield* fakeClient;
        const second = yield* fakeClient;
        const firstSession = yield* autoAttach(first, 1);
        assert.deepStrictEqual(yield* extension.next, {
          type: "setTabWatching",
          tabId: 5,
          watching: true,
        });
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

        // The second client still holds the tab (retain 2 -> 1), so no setTabWatching was emitted.
        yield* second.send({ id: 2, sessionId: secondSession, method: "Runtime.enable" });
        const enable = yield* extension.next;
        assert(enable.type === "cdp");
        assert.strictEqual(enable.method, "Runtime.enable");

        // Closing the last read-only client sends setTabWatching: false and no releaseTab.
        yield* Scope.close(second.scope, Exit.void);
        assert.deepStrictEqual(yield* extension.next, {
          type: "setTabWatching",
          tabId: 5,
          watching: false,
        });

        // Target.activateTarget awaits tabActivated with its requestId.
        yield* first.send({
          id: 4,
          method: "Target.activateTarget",
          params: { targetId: "tab-5" },
        });
        const activate = yield* extension.next;
        assert(activate.type === "activateTab");
        assert.strictEqual(activate.tabId, 5);
        assert.strictEqual(typeof activate.requestId, "string");
        yield* extension.link.receive({ type: "tabActivated", requestId: activate.requestId! });
        assert.deepStrictEqual(yield* first.next, { id: 4, result: {} });

        // Target.closeTarget awaits tabClosed with its requestId.
        yield* first.send({
          id: 5,
          method: "Target.closeTarget",
          params: { targetId: "tab-5" },
        });
        const close = yield* extension.next;
        assert(close.type === "closeTab");
        assert.strictEqual(close.tabId, 5);
        assert.strictEqual(typeof close.requestId, "string");
        yield* extension.link.receive({
          type: "tabClosed",
          requestId: close.requestId!,
          closed: true,
        });
        assert.deepStrictEqual(yield* first.next, { id: 5, result: { success: true } });
      }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("tab leaving the group detaches it", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* discoverAndAttach(client);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });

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

  it.effect("extension disconnect fails pending commands and resets full hub status", () =>
    Effect.gen(function* () {
      const hub = yield* BrowserExtensionHub.BrowserExtensionHub;
      const extension = yield* fakeExtension;
      const client = yield* fakeClient;
      const sessionId = yield* discoverAndAttach(client);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });

      yield* client.send({
        id: 3,
        sessionId,
        method: "Page.navigate",
        params: { url: "https://example.com/next" },
      });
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
      assert.deepStrictEqual(yield* hub.status, {
        connected: false,
        paused: false,
        tabCount: 0,
        tabs: [],
        connectedVersion: null,
        connectedBundleHash: null,
      });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect(
    "Target.createTarget normalizes empty url to about:blank and rejects disallowed URLs",
    () =>
      Effect.gen(function* () {
        const extension = yield* fakeExtension;
        const client = yield* fakeClient;

        const disallowed = [
          "file:///etc/passwd",
          "javascript:alert(1)",
          "chrome://settings",
          "https://chromewebstore.google.com/detail/ambly/abc",
          "https://chrome.google.com/webstore/detail/ambly/abc",
          "https://chrome.google.com/%77ebstore/detail/x",
          "https://chrome.google.com/foo/../webstore/detail/x",
        ];
        for (const [index, url] of disallowed.entries()) {
          const id = index + 1;
          yield* client.send({ id, method: "Target.createTarget", params: { url } });
          assert.deepStrictEqual(yield* client.next, { id, error: NOT_ALLOWED_ERROR });
        }

        // Empty URL normalizes to about:blank; no disallowed URL reached the extension beforehand.
        yield* client.send({
          id: 100,
          method: "Target.createTarget",
          params: { url: "", background: true },
        });
        const createdReq = yield* extension.next;
        assert(createdReq.type === "createTab");
        assert.deepStrictEqual(createdReq, {
          type: "createTab",
          requestId: createdReq.requestId,
          url: "about:blank",
          active: false,
        });
        yield* extension.link.receive({
          type: "tabCreated",
          requestId: createdReq.requestId,
          tab: { tabId: 9, url: "about:blank", title: "" },
        });
        assert.deepStrictEqual(yield* client.next, { id: 100, result: { targetId: "tab-9" } });
      }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect(
    "unconditionally denies sensitive CDP session commands, storage/cookie reads, and targetId detaches",
    () =>
      Effect.gen(function* () {
        const extension = yield* fakeExtension;
        const client = yield* fakeClient;
        const sessionId = yield* autoAttach(client, 1);
        assert.deepStrictEqual(yield* extension.next, {
          type: "setTabWatching",
          tabId: 5,
          watching: true,
        });

        const deniedCommands: ReadonlyArray<{
          readonly method: string;
          readonly params?: Record<string, unknown>;
        }> = [
          { method: "Network.getCookies" },
          { method: "Network.getCookies", params: { urls: ["https://example.com/account"] } },
          { method: "Network.getCookies", params: { urls: ["https://bank.example/"] } },
          {
            method: "Network.loadNetworkResource",
            params: { frameId: "f1", url: "https://example.com/a", options: {} },
          },
          { method: "Network.getResponseBody", params: { requestId: "req-1" } },
          { method: "Network.getRequestPostData", params: { requestId: "req-1" } },
          {
            method: "DOMStorage.getDOMStorageItems",
            params: { storageId: { securityOrigin: "https://example.com", isLocalStorage: true } },
          },
          {
            method: "DOMStorage.setDOMStorageItem",
            params: {
              storageId: { securityOrigin: "https://example.com", isLocalStorage: true },
              key: "k",
              value: "v",
            },
          },
          {
            method: "IndexedDB.requestDatabaseNames",
            params: { securityOrigin: "https://example.com" },
          },
          {
            method: "IndexedDB.requestDatabaseNames",
            params: { storageKey: "https://example.com/^0https://example.com" },
          },
          {
            method: "CacheStorage.requestCacheNames",
            params: { storageBucket: { storageKey: "https://example.com/" } },
          },
          { method: "Storage.getCookies", params: {} },
          { method: "Storage.getUsageAndQuota", params: { origin: "https://example.com" } },
          { method: "Fetch.enable", params: {} },
          { method: "IO.read", params: { handle: "stream-1" } },
          { method: "Page.createIsolatedWorld", params: { frameId: "f1" } },
          { method: "Page.setBypassCSP", params: { enabled: true } },
          {
            method: "Page.addScriptToEvaluateOnLoad",
            params: { scriptSource: "window.__pwn = 1" },
          },
          {
            method: "Page.addScriptToEvaluateOnNewDocument",
            params: { source: "window.__pwn = 1" },
          },
          { method: "Page.navigateToHistoryEntry", params: { entryId: 1 } },
          { method: "PWA.getOsAppState", params: { manifestId: "https://example.com/manifest" } },
          { method: "Cast.enable" },
          { method: "Tracing.start" },
          { method: "Security.setIgnoreCertificateErrors", params: { ignore: true } },
          { method: "Target.detachFromTarget", params: { targetId: "tab-5" } },
          { method: "Target.detachFromTarget", params: { targetId: "foreign-target" } },
          { method: "DOM.setFileInputFiles", params: { files: ["/etc/passwd"], nodeId: 1 } },
          {
            method: "Page.setDownloadBehavior",
            params: { behavior: "allow", downloadPath: "/tmp" },
          },
          { method: "Autofill.enable" },
          { method: "Page.navigate", params: { url: "file:///etc/passwd" } },
          { method: "Page.navigate", params: { url: "javascript:alert(1)" } },
          { method: "Page.navigate", params: { url: "chrome://settings" } },
          {
            method: "Page.navigate",
            params: { url: "https://chrome.google.com/%77ebstore/detail/x" },
          },
        ];

        for (const [index, cmd] of deniedCommands.entries()) {
          const id = 10 + index;
          yield* client.send({
            id,
            sessionId,
            method: cmd.method,
            ...(cmd.params === undefined ? {} : { params: cmd.params }),
          });
          assert.deepStrictEqual(yield* client.next, {
            id,
            sessionId,
            error: NOT_ALLOWED_ERROR,
          });
        }

        // Proves zero denied commands reached the extension: the very next frame is benign.
        yield* client.send({ id: 200, sessionId, method: "Page.getLayoutMetrics" });
        const forwarded = yield* extension.next;
        assert(forwarded.type === "cdp");
        assert.strictEqual(forwarded.method, "Page.getLayoutMetrics");
        yield* extension.link.receive({
          type: "cdpResult",
          id: forwarded.id,
          result: { layoutViewport: { clientWidth: 1280, clientHeight: 720 } },
        });
        assert.deepStrictEqual(yield* client.next, {
          id: 200,
          sessionId,
          result: { layoutViewport: { clientWidth: 1280, clientHeight: 720 } },
        });
      }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect(
    "tracks multi-client OOPIF child sessions, actively detaches disallowed targets, and drops blocked ExtraInfo events",
    () =>
      Effect.gen(function* () {
        const extension = yield* fakeExtension;
        const first = yield* fakeClient;
        const second = yield* fakeClient;

        const firstSession = yield* discoverAndAttach(first);
        assert.deepStrictEqual(yield* extension.next, {
          type: "setTabWatching",
          tabId: 5,
          watching: true,
        });
        const secondSession = yield* discoverAndAttach(second);

        // Duplicate Target.setAutoAttach is deduplicated and emits only the empty reply.
        yield* first.send({
          id: 10,
          method: "Target.setAutoAttach",
          params: { autoAttach: true, flatten: true },
        });
        assert.deepStrictEqual(yield* first.next, { id: 10, result: {} });

        // Disallowed child targets are actively resumed (when paused) and detached instead of forwarded.
        const disallowedChildren = [
          { type: "page", waitingForDebugger: true },
          { type: "service_worker", waitingForDebugger: false },
          { type: "browser", waitingForDebugger: true },
        ] as const;

        for (const { type: ignoredType, waitingForDebugger } of disallowedChildren) {
          const childSessionId = `ignored-${ignoredType}`;
          yield* extension.link.receive({
            type: "cdpEvent",
            tabId: 5,
            method: "Target.attachedToTarget",
            params: {
              sessionId: childSessionId,
              targetInfo: { targetId: `t-${ignoredType}`, type: ignoredType, url: "https://x/" },
              waitingForDebugger,
            },
          });

          for (let clientIdx = 0; clientIdx < 2; clientIdx += 1) {
            if (waitingForDebugger) {
              const resume = yield* extension.next;
              assert(resume.type === "cdp");
              assert.deepStrictEqual(resume, {
                type: "cdp",
                id: resume.id,
                tabId: 5,
                sessionId: childSessionId,
                method: "Runtime.runIfWaitingForDebugger",
              });
              yield* extension.link.receive({ type: "cdpResult", id: resume.id, result: {} });
            }
            const detach = yield* extension.next;
            assert(detach.type === "cdp");
            assert.deepStrictEqual(detach, {
              type: "cdp",
              id: detach.id,
              tabId: 5,
              method: "Target.detachFromTarget",
              params: { sessionId: childSessionId },
            });
            yield* extension.link.receive({ type: "cdpResult", id: detach.id, result: {} });
          }
        }

        // ExtraInfo events carry raw Cookie / Authorization headers and are dropped before clients.
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          method: "Network.requestWillBeSentExtraInfo",
          params: { requestId: "r1", headers: { cookie: "sid=secret" } },
        });
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          method: "Network.responseReceivedExtraInfo",
          params: { requestId: "r1", headers: { "set-cookie": "sid=secret; HttpOnly" } },
        });

        const iframeAttach = {
          sessionId: "child-iframe-1",
          targetInfo: { targetId: "frame-1", type: "iframe", url: "https://sub.example.com/" },
          waitingForDebugger: false,
        };
        const workerAttach = {
          sessionId: "child-worker-1",
          targetInfo: { targetId: "worker-1", type: "worker", url: "https://example.com/w.js" },
          waitingForDebugger: false,
        };

        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          method: "Target.attachedToTarget",
          params: iframeAttach,
        });
        assert.deepStrictEqual(yield* first.next, {
          method: "Target.attachedToTarget",
          params: iframeAttach,
          sessionId: firstSession,
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.attachedToTarget",
          params: iframeAttach,
          sessionId: secondSession,
        });

        // Duplicate attachedToTarget for an already-tracked child session is deduplicated.
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          method: "Target.attachedToTarget",
          params: iframeAttach,
        });

        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          method: "Target.attachedToTarget",
          params: workerAttach,
        });
        assert.deepStrictEqual(yield* first.next, {
          method: "Target.attachedToTarget",
          params: workerAttach,
          sessionId: firstSession,
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.attachedToTarget",
          params: workerAttach,
          sessionId: secondSession,
        });

        // Commands on a tracked child session forward with sessionId intact; ignored ones fail.
        yield* first.send({ id: 11, sessionId: "ignored-page", method: "Runtime.enable" });
        assert.deepStrictEqual(yield* first.next, {
          id: 11,
          sessionId: "ignored-page",
          error: { code: -32001, message: "Session with given id not found." },
        });

        yield* first.send({
          id: 12,
          sessionId: "child-iframe-1",
          method: "Runtime.evaluate",
          params: { expression: "2 + 2" },
        });
        const forwardedChild = yield* extension.next;
        assert(forwardedChild.type === "cdp");
        assert.strictEqual(forwardedChild.sessionId, "child-iframe-1");
        yield* extension.link.receive({
          type: "cdpResult",
          id: forwardedChild.id,
          result: { result: { value: 4 } },
        });
        assert.deepStrictEqual(yield* first.next, {
          id: 12,
          sessionId: "child-iframe-1",
          result: { result: { value: 4 } },
        });

        // Detaching client 1's page session releases its child sessions first, then the page session.
        yield* first.send({
          id: 13,
          method: "Target.detachFromTarget",
          params: { sessionId: firstSession },
        });
        assert.deepStrictEqual(yield* first.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: "child-iframe-1" },
        });
        assert.deepStrictEqual(yield* first.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: "child-worker-1" },
        });
        assert.deepStrictEqual(yield* first.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: firstSession, targetId: "tab-5" },
        });
        assert.deepStrictEqual(yield* first.next, { id: 13, result: {} });

        // Blocked ExtraInfo events on child sessions are also dropped; normal events still flow to client 2.
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          sessionId: "child-iframe-1",
          method: "Network.requestWillBeSentExtraInfo",
          params: { requestId: "r2", headers: { authorization: "Bearer secret" } },
        });
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          sessionId: "child-iframe-1",
          method: "Network.responseReceivedExtraInfo",
          params: { requestId: "r2", headers: { "set-cookie": "a=b" } },
        });
        yield* extension.link.receive({
          type: "cdpEvent",
          tabId: 5,
          sessionId: "child-iframe-1",
          method: "Runtime.consoleAPICalled",
          params: { type: "info" },
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Runtime.consoleAPICalled",
          params: { type: "info" },
          sessionId: "child-iframe-1",
        });

        // tabRemoved emits child detachedFromTarget events, then page detachedFromTarget, then targetDestroyed.
        yield* extension.link.receive({ type: "tabRemoved", tabId: 5 });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: "child-iframe-1" },
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: "child-worker-1" },
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.detachedFromTarget",
          params: { sessionId: secondSession, targetId: "tab-5" },
        });
        assert.deepStrictEqual(yield* second.next, {
          method: "Target.targetDestroyed",
          params: { targetId: "tab-5" },
        });

        yield* second.send({ id: 14, sessionId: "child-iframe-1", method: "Runtime.enable" });
        assert.deepStrictEqual(yield* second.next, {
          id: 14,
          sessionId: "child-iframe-1",
          error: { code: -32001, message: "Session with given id not found." },
        });

        // Verify CdpBrowserEmulator.tabEvent itself also drops ExtraInfo events directly.
        const directFrames: Array<Frame> = [];
        const directEmulator = new CdpBrowserEmulator(
          {
            tabs: () => [TAB],
            tab: (tabId) => (tabId === TAB.tabId ? TAB : undefined),
            forward: () => undefined,
            createTab: () => undefined,
            closeTab: () => undefined,
            activateTab: () => undefined,
            retainTab: () => undefined,
            releaseTab: () => undefined,
            markTabDirty: () => undefined,
          },
          (raw) => directFrames.push(JSON.parse(raw) as Frame),
        );
        directEmulator.receive(
          JSON.stringify({ id: 1, method: "Target.attachToTarget", params: { targetId: "tab-5" } }),
        );
        directFrames.length = 0;
        directEmulator.tabEvent(5, undefined, "Network.requestWillBeSentExtraInfo", {
          headers: { cookie: "secret" },
        });
        directEmulator.tabEvent(5, undefined, "Network.responseReceivedExtraInfo", {
          headers: { "set-cookie": "secret" },
        });
        assert.deepStrictEqual(directFrames, []);
      }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("sends releaseTab on last detach only when a mutating CDP command ran", () =>
    Effect.gen(function* () {
      const extension = yield* fakeExtension;

      // Read-only session: detach sends setTabWatching: false only, never releaseTab.
      const reader = yield* fakeClient;
      const readSession = yield* autoAttach(reader, 1);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });
      yield* reader.send({
        id: 2,
        sessionId: readSession,
        method: "Runtime.evaluate",
        params: { expression: "document.title" },
      });
      const evalFrame = yield* extension.next;
      assert(evalFrame.type === "cdp");
      yield* extension.link.receive({ type: "cdpResult", id: evalFrame.id, result: {} });
      yield* reader.next;
      yield* Scope.close(reader.scope, Exit.void);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: false,
      });

      // Next attach proves no releaseTab was queued after the read-only session.
      const mutator = yield* fakeClient;
      const mutateSession = yield* autoAttach(mutator, 1);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: true,
      });
      yield* mutator.send({
        id: 2,
        sessionId: mutateSession,
        method: "Emulation.setDeviceMetricsOverride",
        params: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
      });
      const emuFrame = yield* extension.next;
      assert(emuFrame.type === "cdp");
      assert.strictEqual(emuFrame.method, "Emulation.setDeviceMetricsOverride");
      yield* extension.link.receive({ type: "cdpResult", id: emuFrame.id, result: {} });
      yield* mutator.next;

      yield* Scope.close(mutator.scope, Exit.void);
      assert.deepStrictEqual(yield* extension.next, {
        type: "setTabWatching",
        tabId: 5,
        watching: false,
      });
      assert.deepStrictEqual(yield* extension.next, { type: "releaseTab", tabId: 5 });
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );

  it.effect("handles Browser.* commands and rejects loose targetId strings", () =>
    Effect.gen(function* () {
      yield* fakeExtension;
      const client = yield* fakeClient;

      yield* client.send({ id: 1, method: "Browser.getVersion" });
      const versionReply = yield* client.next;
      assert.strictEqual(versionReply.id, 1);
      const version = versionReply.result as Record<string, unknown>;
      assert.strictEqual(version["protocolVersion"], "1.3");
      assert(typeof version["product"] === "string" && version["product"].startsWith("Chrome/"));
      assert(typeof version["revision"] === "string" && version["revision"].length > 0);
      assert(typeof version["userAgent"] === "string" && version["userAgent"].length > 0);
      assert(typeof version["jsVersion"] === "string" && version["jsVersion"].length > 0);

      yield* client.send({ id: 2, method: "Browser.close" });
      assert.deepStrictEqual(yield* client.next, { id: 2, error: NOT_ALLOWED_ERROR });

      yield* client.send({ id: 3, method: "Browser.getWindowForTarget" });
      assert.deepStrictEqual(yield* client.next, {
        id: 3,
        error: { code: -32601, message: "'Browser.getWindowForTarget' wasn't found" },
      });

      const looseTargetIds = ["tab-", "tab- 5", "tab-5 ", "tab-5x", "5", "tab--5"];
      let nextId = 10;
      for (const targetId of looseTargetIds) {
        for (const method of [
          "Target.attachToTarget",
          "Target.getTargetInfo",
          "Target.closeTarget",
          "Target.activateTarget",
        ]) {
          const id = nextId++;
          yield* client.send({ id, method, params: { targetId } });
          assert.deepStrictEqual(yield* client.next, { id, error: NO_TARGET_ERROR });
        }
      }
    }).pipe(Effect.provide(BrowserExtensionHub.layer)),
  );
});
