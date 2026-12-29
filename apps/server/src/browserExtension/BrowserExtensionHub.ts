import {
  BROWSER_EXTENSION_CLOSE,
  type BrowserExtensionClose,
  type BrowserExtensionTab,
  type ExtensionToServer,
  type ServerToExtension,
} from "@t3tools/contracts/browserExtension";
import {
  isAllowedNavigationUrl,
  isBlockedCdpEvent,
  isDeniedCdpSessionCommand,
  isMutatingCdpCommand,
} from "@t3tools/contracts/browserExtensionCdp";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import {
  CdpBrowserEmulator,
  type CdpEmulatorHost,
  type CdpError,
  type CdpReply,
  targetIdOf,
} from "./CdpBrowserEmulator.ts";

export class BrowserExtensionRpcError extends Schema.TaggedError<BrowserExtensionRpcError>()(
  "BrowserExtensionRpcError",
  {
    code: Schema.Number,
    message: Schema.String,
  },
) {}

export interface BrowserExtensionHubState {
  readonly connected: boolean;
  readonly paused: boolean;
  readonly tabCount: number;
  readonly tabs: ReadonlyArray<BrowserExtensionTab>;
  readonly connectedVersion: string | null;
  readonly connectedBundleHash: string | null;
}

export interface ExtensionLink {
  readonly receive: (message: ExtensionToServer) => Effect.Effect<void>;
  /** Completes when the hub drops this extension (replaced or pairing revoked); close the socket with it. */
  readonly dropped: Effect.Effect<BrowserExtensionClose>;
}

export interface CdpClient {
  readonly receive: (raw: string) => Effect.Effect<void>;
  /** Completes when the hub disconnects this client (e.g. pairing revoked or stalled outbox). */
  readonly dropped: Effect.Effect<void>;
}

export interface CreateTabBatchResult {
  readonly url: string;
  readonly tabId?: number | undefined;
  readonly tab?: BrowserExtensionTab | undefined;
  readonly error?: string | undefined;
}

export interface CloseTabBatchResult {
  readonly tabId: number;
  readonly closed: boolean;
  readonly error?: string | undefined;
}

export class BrowserExtensionHub extends Context.Service<
  BrowserExtensionHub,
  {
    readonly attachExtension: (
      send: (message: ServerToExtension) => Effect.Effect<void>,
      meta?: { readonly version?: string; readonly bundleHash?: string },
    ) => Effect.Effect<ExtensionLink, never, Scope.Scope>;
    readonly connectClient: (
      send: (raw: string) => Effect.Effect<void>,
    ) => Effect.Effect<CdpClient, never, Scope.Scope>;
    readonly status: Effect.Effect<BrowserExtensionHubState>;
    readonly statusChanges: Stream.Stream<BrowserExtensionHubState>;
    readonly tabRemovedEvents: Stream.Stream<number>;
    readonly isConnected: Effect.Effect<boolean>;
    readonly isPaused: Effect.Effect<boolean>;
    readonly notifyStateChanged: Effect.Effect<void>;
    readonly revokeExtension: Effect.Effect<void>;
    /** Native fast RPCs for HeliumBrowserEngine & Settings UI */
    readonly sendAction: (
      action: string,
      params?: Readonly<Record<string, unknown>>,
      options?: { readonly tabId?: number; readonly timeoutMs?: number },
    ) => Effect.Effect<unknown, BrowserExtensionRpcError>;
    readonly sendCdp: (
      tabId: number,
      method: string,
      params?: unknown,
      options?: { readonly sessionId?: string; readonly timeoutMs?: number },
    ) => Effect.Effect<unknown, BrowserExtensionRpcError>;
    readonly createTab: (
      url: string,
      options?: { readonly active?: boolean; readonly timeoutMs?: number },
    ) => Effect.Effect<BrowserExtensionTab, BrowserExtensionRpcError>;
    readonly createTabs: (
      urls: ReadonlyArray<string>,
      options?: {
        readonly active?: boolean | undefined;
        readonly waitUntil?: "none" | "domcontentloaded" | "load" | undefined;
        readonly timeoutMs?: number | undefined;
      },
    ) => Effect.Effect<ReadonlyArray<CreateTabBatchResult>, BrowserExtensionRpcError>;
    readonly closeTab: (
      tabId: number,
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<boolean, BrowserExtensionRpcError>;
    readonly closeTabs: (
      tabIds: ReadonlyArray<number>,
      options?: { readonly timeoutMs?: number | undefined },
    ) => Effect.Effect<ReadonlyArray<CloseTabBatchResult>, BrowserExtensionRpcError>;
    readonly unshareTab: (
      tabId: number,
      options?: { readonly timeoutMs?: number | undefined },
    ) => Effect.Effect<boolean, BrowserExtensionRpcError>;
    readonly setPaused: (paused: boolean) => Effect.Effect<boolean>;
    readonly sendServerState: (updateAvailable: boolean) => Effect.Effect<boolean>;
    readonly focusTab: (
      tabId: number,
      options?: { readonly focusWindow?: boolean; readonly timeoutMs?: number },
    ) => Effect.Effect<void, BrowserExtensionRpcError>;
    readonly reloadExtension: Effect.Effect<boolean>;
    readonly getTab: (tabId: number) => Effect.Effect<BrowserExtensionTab | undefined>;
    readonly listTabs: Effect.Effect<ReadonlyArray<BrowserExtensionTab>>;
  }
>()("t3/browserExtension/BrowserExtensionHub") {}

const EXTENSION_OUTBOX_CAPACITY = 1024;
const CDP_CLIENT_OUTBOX_CAPACITY = 512;
const MAX_PENDING_COMMANDS = 512;
const MAX_PENDING_TAB_OPS = 128;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEFAULT_CREATE_TABS_WAIT_TIMEOUT_MS = 45_000;
const CLIENT_TIMEOUT_SWEEP_INTERVAL = "1 second";
const STATUS_PUBSUB_CAPACITY = 16;
const TAB_REMOVED_PUBSUB_CAPACITY = 64;

const DISCONNECTED: CdpError = { code: -32000, message: "Browser extension disconnected." };
const TARGET_CLOSED: CdpError = { code: -32000, message: "Target closed." };
const TIMED_OUT: CdpError = { code: -32000, message: "Browser extension request timed out." };
const QUEUE_FULL: CdpError = {
  code: -32000,
  message: "Too many pending browser extension requests.",
};
const OUTBOX_FULL: CdpError = { code: -32000, message: "Browser extension send queue is full." };
const NOT_ALLOWED: CdpError = { code: -32601, message: "Not allowed through the Ambly extension" };

interface Extension {
  readonly outbox: Queue.Queue<ServerToExtension>;
  readonly dropped: Queue.Queue<BrowserExtensionClose>;
  readonly version: string | null;
  readonly bundleHash: string | null;
}

interface ClientEntry {
  readonly owner: object;
  readonly emulator: CdpBrowserEmulator;
  readonly dropped: Deferred.Deferred<void>;
}

interface PendingCdpEntry {
  readonly tabId: number;
  readonly owner?: object;
  readonly deadlineMs?: number;
  readonly reply: (reply: CdpReply) => void;
}

interface PendingActionEntry {
  readonly tabId?: number;
  readonly deferred: Deferred.Deferred<unknown, BrowserExtensionRpcError>;
}

interface TabCreatedResult {
  readonly tabId?: number | undefined;
  readonly tab?: BrowserExtensionTab | undefined;
  readonly error?: string | undefined;
}

interface TabClosedResult {
  readonly closed: boolean;
  readonly error?: string | undefined;
}

interface TabActivatedResult {
  readonly error?: string | undefined;
}

interface PendingTabOp<T> {
  readonly owner?: object;
  readonly deadlineMs?: number;
  readonly done: (result: T) => void;
}

const sameDialog = (a: BrowserExtensionTab["dialog"], b: BrowserExtensionTab["dialog"]): boolean =>
  a === b || (a !== undefined && b !== undefined && a.type === b.type && a.message === b.message);

const sameTab = (a: BrowserExtensionTab, b: BrowserExtensionTab): boolean =>
  a.tabId === b.tabId &&
  a.url === b.url &&
  a.title === b.title &&
  a.active === b.active &&
  a.loading === b.loading &&
  a.windowId === b.windowId &&
  a.index === b.index &&
  a.pinned === b.pinned &&
  a.audible === b.audible &&
  a.muted === b.muted &&
  a.groupId === b.groupId &&
  a.openerTabId === b.openerTabId &&
  sameDialog(a.dialog, b.dialog);

const sameTabCdpMetadata = (a: BrowserExtensionTab, b: BrowserExtensionTab): boolean =>
  a.url === b.url && a.title === b.title;

const tabOriginOf = (tab: BrowserExtensionTab | undefined): string | undefined => {
  if (tab === undefined || !URL.canParse(tab.url)) return undefined;
  const origin = new URL(tab.url).origin;
  return origin === "null" ? undefined : origin;
};

const make = Effect.gen(function* () {
  const statePubSub = yield* PubSub.sliding<BrowserExtensionHubState>(STATUS_PUBSUB_CAPACITY);
  const tabRemovedPubSub = yield* PubSub.sliding<number>(TAB_REMOVED_PUBSUB_CAPACITY);
  let stateSubscriberCount = 0;
  let tabRemovedSubscriberCount = 0;
  const pendingRemovedTabIds: Array<number> = [];
  let extension: Extension | undefined;
  let paused = false;
  let nextId = 1;
  const tabs = new Map<number, BrowserExtensionTab>();
  let cachedSortedTabs: ReadonlyArray<BrowserExtensionTab> | undefined;
  const clients = new Set<ClientEntry>();
  const pending = new Map<number, PendingCdpEntry>();
  const pendingActions = new Map<number, PendingActionEntry>();
  const creates = new Map<string, PendingTabOp<TabCreatedResult>>();
  const createsBatch = new Map<
    string,
    Deferred.Deferred<ReadonlyArray<CreateTabBatchResult>, BrowserExtensionRpcError>
  >();
  const closes = new Map<string, PendingTabOp<TabClosedResult>>();
  const closesBatch = new Map<
    string,
    Deferred.Deferred<ReadonlyArray<CloseTabBatchResult>, BrowserExtensionRpcError>
  >();
  const unshares = new Map<string, Deferred.Deferred<boolean, BrowserExtensionRpcError>>();
  const activates = new Map<string, PendingTabOp<TabActivatedResult>>();
  /** Page sessions per tab across all clients. */
  const retained = new Map<number, number>();
  /** Tabs whose debugger state was mutated by a CDP command and need reset on last release. */
  const dirtyTabs = new Set<number>();

  const pendingCommandCount = () => pending.size + pendingActions.size;
  const pendingTabOpCount = () =>
    creates.size +
    createsBatch.size +
    closes.size +
    closesBatch.size +
    unshares.size +
    activates.size;

  const sortedTabs = (): ReadonlyArray<BrowserExtensionTab> => {
    if (cachedSortedTabs === undefined) {
      cachedSortedTabs = Array.from(tabs.values()).toSorted(
        (a, b) =>
          (a.windowId ?? 0) - (b.windowId ?? 0) ||
          (a.index ?? 0) - (b.index ?? 0) ||
          a.tabId - b.tabId,
      );
    }
    return cachedSortedTabs;
  };

  const snapshot = (): BrowserExtensionHubState => {
    const tabList = sortedTabs();
    return {
      connected: extension !== undefined,
      paused: extension !== undefined ? paused : false,
      tabCount: tabList.length,
      tabs: tabList,
      connectedVersion: extension?.version ?? null,
      connectedBundleHash: extension?.bundleHash ?? null,
    };
  };

  const emitState = Effect.suspend(() => {
    if (stateSubscriberCount === 0) return Effect.void;
    return PubSub.publish(statePubSub, snapshot()).pipe(Effect.asVoid);
  });

  const flushRemovedTabs = Effect.suspend(() => {
    if (pendingRemovedTabIds.length === 0) return Effect.void;
    const ids = pendingRemovedTabIds.splice(0, pendingRemovedTabIds.length);
    return PubSub.publishAll(tabRemovedPubSub, ids).pipe(Effect.asVoid);
  });

  const toExtension = (message: ServerToExtension): boolean => {
    if (!extension) return false;
    return Queue.offerUnsafe(extension.outbox, message);
  };

  const clearClientPending = (owner: object) => {
    for (const [id, entry] of pending) if (entry.owner === owner) pending.delete(id);
    for (const [id, entry] of creates) if (entry.owner === owner) creates.delete(id);
    for (const [id, entry] of closes) if (entry.owner === owner) closes.delete(id);
    for (const [id, entry] of activates) if (entry.owner === owner) activates.delete(id);
  };

  const expireClientPending = (owner: object, now: number) => {
    for (const [id, entry] of pending) {
      if (entry.owner !== owner || entry.deadlineMs === undefined || now < entry.deadlineMs) {
        continue;
      }
      pending.delete(id);
      entry.reply({ error: TIMED_OUT });
    }
    for (const [id, entry] of creates) {
      if (entry.owner !== owner || entry.deadlineMs === undefined || now < entry.deadlineMs) {
        continue;
      }
      creates.delete(id);
      entry.done({ error: TIMED_OUT.message });
    }
    for (const [id, entry] of closes) {
      if (entry.owner !== owner || entry.deadlineMs === undefined || now < entry.deadlineMs) {
        continue;
      }
      closes.delete(id);
      entry.done({ closed: false, error: TIMED_OUT.message });
    }
    for (const [id, entry] of activates) {
      if (entry.owner !== owner || entry.deadlineMs === undefined || now < entry.deadlineMs) {
        continue;
      }
      activates.delete(id);
      entry.done({ error: TIMED_OUT.message });
    }
  };

  const disconnectClient = (entry: ClientEntry) => {
    if (!clients.delete(entry)) return;
    entry.emulator.close();
    clearClientPending(entry.owner);
    Deferred.doneUnsafe(entry.dropped, Effect.void);
  };

  const disconnectAllClients = () => {
    for (const entry of Array.from(clients)) disconnectClient(entry);
  };

  const hostFor = (owner: object, nowMs: () => number): CdpEmulatorHost => ({
    tabs: () => tabs.values(),
    tab: (tabId) => tabs.get(tabId),
    forward: (tabId, sessionId, method, params, reply) => {
      if (!extension) return reply({ error: DISCONNECTED });
      if (pendingCommandCount() >= MAX_PENDING_COMMANDS) return reply({ error: QUEUE_FULL });
      const id = nextId++;
      pending.set(id, { tabId, owner, deadlineMs: nowMs() + DEFAULT_COMMAND_TIMEOUT_MS, reply });
      const sent = toExtension({
        type: "cdp",
        id,
        tabId,
        ...(sessionId === undefined ? {} : { sessionId }),
        method,
        ...(params === undefined ? {} : { params }),
      });
      if (!sent) {
        pending.delete(id);
        reply({ error: OUTBOX_FULL });
      }
    },
    createTab: (url, done, active) => {
      if (!extension) return done({ error: DISCONNECTED });
      if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) return done({ error: QUEUE_FULL });
      const requestId = String(nextId++);
      creates.set(requestId, {
        owner,
        deadlineMs: nowMs() + DEFAULT_COMMAND_TIMEOUT_MS,
        done: (result) => {
          const createdTabId = result.tab?.tabId ?? result.tabId;
          done(
            createdTabId === undefined
              ? { error: { code: -32000, message: result.error ?? "Failed to create tab." } }
              : { result: { targetId: targetIdOf(createdTabId) } },
          );
        },
      });
      const sent = toExtension({
        type: "createTab",
        requestId,
        url,
        ...(active === undefined ? {} : { active }),
      });
      if (!sent) {
        creates.delete(requestId);
        done({ error: OUTBOX_FULL });
      }
    },
    closeTab: (tabId, done) => {
      if (!extension) return done({ error: DISCONNECTED });
      if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) return done({ error: QUEUE_FULL });
      const requestId = String(nextId++);
      closes.set(requestId, {
        owner,
        deadlineMs: nowMs() + DEFAULT_COMMAND_TIMEOUT_MS,
        done: (result) =>
          done(
            result.error !== undefined
              ? { error: { code: -32000, message: result.error } }
              : { result: { success: result.closed } },
          ),
      });
      const sent = toExtension({ type: "closeTab", requestId, tabId });
      if (!sent) {
        closes.delete(requestId);
        done({ error: OUTBOX_FULL });
      }
    },
    activateTab: (tabId, done) => {
      if (!extension) return done({ error: DISCONNECTED });
      if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) return done({ error: QUEUE_FULL });
      const requestId = String(nextId++);
      activates.set(requestId, {
        owner,
        deadlineMs: nowMs() + DEFAULT_COMMAND_TIMEOUT_MS,
        done: (result) =>
          done(
            result.error !== undefined
              ? { error: { code: -32000, message: result.error } }
              : { result: {} },
          ),
      });
      const sent = toExtension({ type: "activateTab", requestId, tabId });
      if (!sent) {
        activates.delete(requestId);
        done({ error: OUTBOX_FULL });
      }
    },
    retainTab: (tabId) => {
      const previous = retained.get(tabId) ?? 0;
      retained.set(tabId, previous + 1);
      if (previous === 0 && tabs.has(tabId)) {
        toExtension({ type: "setTabWatching", tabId, watching: true });
      }
    },
    releaseTab: (tabId) => {
      const count = retained.get(tabId);
      if (count === undefined) return;
      if (count > 1) {
        retained.set(tabId, count - 1);
        return;
      }
      retained.delete(tabId);
      const wasDirty = dirtyTabs.delete(tabId);
      if (tabs.has(tabId)) {
        toExtension({ type: "setTabWatching", tabId, watching: false });
        if (wasDirty) toExtension({ type: "releaseTab", tabId });
      }
    },
    markTabDirty: (tabId) => {
      dirtyTabs.add(tabId);
    },
  });

  const putTab = (tab: BrowserExtensionTab): boolean => {
    const known = tabs.get(tab.tabId);
    if (known !== undefined && sameTab(known, tab)) return false;
    tabs.set(tab.tabId, tab);
    cachedSortedTabs = undefined;
    if (!known) {
      for (const client of clients) client.emulator.tabAdded(tab);
      return true;
    }
    if (!sameTabCdpMetadata(known, tab)) {
      for (const client of clients) client.emulator.tabUpdated(tab);
    }
    return true;
  };

  const removeTab = (tabId: number, error: CdpError): boolean => {
    if (!tabs.delete(tabId)) return false;
    cachedSortedTabs = undefined;
    if (tabRemovedSubscriberCount > 0) {
      pendingRemovedTabIds.push(tabId);
    }
    retained.delete(tabId);
    dirtyTabs.delete(tabId);
    for (const [id, entry] of pending) {
      if (entry.tabId !== tabId) continue;
      pending.delete(id);
      entry.reply({ error });
    }
    for (const [id, entry] of pendingActions) {
      if (entry.tabId !== tabId) continue;
      pendingActions.delete(id);
      Deferred.doneUnsafe(entry.deferred, Effect.fail(new BrowserExtensionRpcError(error)));
    }
    for (const client of clients) client.emulator.tabRemoved(tabId);
    return true;
  };

  const disconnect = (link: Extension): boolean => {
    if (extension !== link) return false;
    extension = undefined;
    paused = false;
    for (const tabId of Array.from(tabs.keys())) removeTab(tabId, DISCONNECTED);
    retained.clear();
    dirtyTabs.clear();
    for (const entry of pending.values()) entry.reply({ error: DISCONNECTED });
    pending.clear();
    for (const entry of pendingActions.values()) {
      Deferred.doneUnsafe(entry.deferred, Effect.fail(new BrowserExtensionRpcError(DISCONNECTED)));
    }
    pendingActions.clear();
    for (const entry of creates.values()) entry.done({ error: DISCONNECTED.message });
    creates.clear();
    for (const deferred of createsBatch.values()) {
      Deferred.doneUnsafe(deferred, Effect.fail(new BrowserExtensionRpcError(DISCONNECTED)));
    }
    createsBatch.clear();
    for (const entry of closes.values()) entry.done({ closed: false, error: DISCONNECTED.message });
    closes.clear();
    for (const deferred of closesBatch.values()) {
      Deferred.doneUnsafe(deferred, Effect.fail(new BrowserExtensionRpcError(DISCONNECTED)));
    }
    closesBatch.clear();
    for (const deferred of unshares.values()) {
      Deferred.doneUnsafe(deferred, Effect.fail(new BrowserExtensionRpcError(DISCONNECTED)));
    }
    unshares.clear();
    for (const entry of activates.values()) entry.done({ error: DISCONNECTED.message });
    activates.clear();
    return true;
  };

  const drop = (close: BrowserExtensionClose): boolean => {
    if (!extension) return false;
    const link = extension;
    const disconnected = disconnect(link);
    Queue.offerUnsafe(link.dropped, close);
    return disconnected;
  };

  const receiveSync = (link: Extension, message: ExtensionToServer): boolean => {
    if (extension !== link) return false;
    switch (message.type) {
      case "ping": {
        toExtension(message.ts === undefined ? { type: "pong" } : { type: "pong", ts: message.ts });
        return false;
      }
      case "tabs": {
        let changed = false;
        if (message.paused !== undefined && message.paused !== paused) {
          paused = message.paused;
          changed = true;
        }
        const current = new Set(message.tabs.map((tab) => tab.tabId));
        for (const tabId of Array.from(tabs.keys())) {
          if (!current.has(tabId) && removeTab(tabId, TARGET_CLOSED)) {
            changed = true;
          }
        }
        for (const tab of message.tabs) {
          if (putTab(tab)) changed = true;
        }
        return changed;
      }
      case "tabAdded":
      case "tabUpdated":
        return putTab(message.tab);
      case "tabRemoved":
        return removeTab(message.tabId, TARGET_CLOSED);
      case "state": {
        if (paused === message.paused) return false;
        paused = message.paused;
        return true;
      }
      case "cdpResult": {
        const entry = pending.get(message.id);
        if (!entry) return false;
        pending.delete(message.id);
        entry.reply(
          message.error === undefined ? { result: message.result } : { error: message.error },
        );
        return false;
      }
      case "actionResult": {
        const entry = pendingActions.get(message.id);
        if (!entry) return false;
        pendingActions.delete(message.id);
        Deferred.doneUnsafe(
          entry.deferred,
          message.error === undefined
            ? Effect.succeed(message.result)
            : Effect.fail(new BrowserExtensionRpcError(message.error)),
        );
        return false;
      }
      case "cdpEvent": {
        if (!tabs.has(message.tabId) || isBlockedCdpEvent(message.method)) return false;
        for (const client of clients) {
          client.emulator.tabEvent(
            message.tabId,
            message.sessionId,
            message.method,
            message.params,
          );
        }
        return false;
      }
      case "tabCreated": {
        const changed = message.tab !== undefined ? putTab(message.tab) : false;
        const entry = creates.get(message.requestId);
        if (entry !== undefined) {
          creates.delete(message.requestId);
          entry.done(message);
        }
        return changed;
      }
      case "tabsCreated": {
        let changed = false;
        for (const item of message.results) {
          if (item.tab !== undefined && putTab(item.tab)) {
            changed = true;
          }
        }
        const deferred = createsBatch.get(message.requestId);
        if (deferred !== undefined) {
          createsBatch.delete(message.requestId);
          const resolved: ReadonlyArray<CreateTabBatchResult> = message.results.map((item) => {
            const tab = item.tab ?? (item.tabId !== undefined ? tabs.get(item.tabId) : undefined);
            return {
              url: item.url,
              ...(item.tabId === undefined ? {} : { tabId: item.tabId }),
              ...(tab === undefined ? {} : { tab }),
              ...(item.error === undefined ? {} : { error: item.error }),
            };
          });
          Deferred.doneUnsafe(deferred, Effect.succeed(resolved));
        }
        return changed;
      }
      case "tabClosed": {
        const entry = closes.get(message.requestId);
        if (entry !== undefined) {
          closes.delete(message.requestId);
          entry.done(message);
        }
        return false;
      }
      case "tabsClosed": {
        const deferred = closesBatch.get(message.requestId);
        if (deferred !== undefined) {
          closesBatch.delete(message.requestId);
          Deferred.doneUnsafe(deferred, Effect.succeed(message.results));
        }
        return false;
      }
      case "tabUnshared": {
        const deferred = unshares.get(message.requestId);
        if (deferred !== undefined) {
          unshares.delete(message.requestId);
          Deferred.doneUnsafe(
            deferred,
            message.error !== undefined
              ? Effect.fail(new BrowserExtensionRpcError({ code: -32000, message: message.error }))
              : Effect.succeed(message.unshared),
          );
        }
        return false;
      }
      case "tabActivated": {
        const entry = activates.get(message.requestId);
        if (entry !== undefined) {
          activates.delete(message.requestId);
          entry.done(message);
        }
        return false;
      }
      case "hello":
        return false;
    }
  };

  const drain = <A>(outbox: Queue.Queue<A>, send: (item: A) => Effect.Effect<void>) =>
    Queue.take(outbox).pipe(Effect.flatMap(send), Effect.forever, Effect.forkScoped);

  const awaitWithTimeout = <A>(
    deferred: Deferred.Deferred<A, BrowserExtensionRpcError>,
    timeoutMs: number,
    cleanup: () => void,
  ): Effect.Effect<A, BrowserExtensionRpcError> =>
    Deferred.await(deferred).pipe(
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new BrowserExtensionRpcError(TIMED_OUT)),
          onSome: Effect.succeed,
        }),
      ),
      Effect.ensuring(Effect.sync(cleanup)),
    );

  // Sends go through a bounded queue per peer so a slow socket never blocks or grows unboundedly.
  const attachExtension = Effect.fn("BrowserExtensionHub.attachExtension")(function* (
    send: (message: ServerToExtension) => Effect.Effect<void>,
    meta?: { readonly version?: string; readonly bundleHash?: string },
  ) {
    const outbox = yield* Queue.bounded<ServerToExtension>(EXTENSION_OUTBOX_CAPACITY);
    yield* drain(outbox, send);
    const link: Extension = {
      outbox,
      dropped: yield* Queue.bounded<BrowserExtensionClose>(1),
      version: meta?.version ?? null,
      bundleHash: meta?.bundleHash ?? null,
    };
    drop(BROWSER_EXTENSION_CLOSE.replaced);
    yield* flushRemovedTabs;
    paused = false;
    extension = link;
    yield* emitState;
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (disconnect(link)) {
          yield* flushRemovedTabs;
          yield* emitState;
        }
      }),
    );
    // Hot per-frame dispatch; avoid allocating a span for every incoming CDP event.
    const receive = Effect.fnUntraced(function* (message: ExtensionToServer) {
      const changed = receiveSync(link, message);
      yield* flushRemovedTabs;
      if (changed) yield* emitState;
    });
    return {
      receive,
      dropped: Queue.take(link.dropped),
    } satisfies ExtensionLink;
  });

  const connectClient = Effect.fn("BrowserExtensionHub.connectClient")(function* (
    send: (raw: string) => Effect.Effect<void>,
  ) {
    const clock = yield* Clock.Clock;
    const outbox = yield* Queue.bounded<string>(CDP_CLIENT_OUTBOX_CAPACITY);
    yield* drain(outbox, send);
    const owner = {};
    const dropped = yield* Deferred.make<void>();
    let clientEntry: ClientEntry | undefined;
    const emulator = new CdpBrowserEmulator(
      hostFor(owner, () => clock.currentTimeMillisUnsafe()),
      (frame) => {
        if (!Queue.offerUnsafe(outbox, frame) && clientEntry !== undefined) {
          disconnectClient(clientEntry);
        }
      },
    );
    clientEntry = { owner, emulator, dropped };
    clients.add(clientEntry);
    const entry = clientEntry;
    yield* Effect.sleep(CLIENT_TIMEOUT_SWEEP_INTERVAL).pipe(
      Effect.andThen(
        Effect.sync(() => expireClientPending(owner, clock.currentTimeMillisUnsafe())),
      ),
      Effect.forever,
      Effect.forkScoped,
    );
    yield* Effect.addFinalizer(() => Effect.sync(() => disconnectClient(entry)));
    return {
      receive: (raw) => Effect.sync(() => emulator.receive(raw)),
      dropped: Deferred.await(dropped),
    } satisfies CdpClient;
  });

  const sendAction = Effect.fn("BrowserExtensionHub.sendAction")(function* (
    action: string,
    params?: Readonly<Record<string, unknown>>,
    options?: { readonly tabId?: number; readonly timeoutMs?: number },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (options?.tabId !== undefined && !tabs.has(options.tabId)) {
      return yield* new BrowserExtensionRpcError(TARGET_CLOSED);
    }
    if (pendingCommandCount() >= MAX_PENDING_COMMANDS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const id = nextId++;
    const deferred = yield* Deferred.make<unknown, BrowserExtensionRpcError>();
    pendingActions.set(id, {
      ...(options?.tabId === undefined ? {} : { tabId: options.tabId }),
      deferred,
    });
    const sent = toExtension({
      type: "action",
      id,
      ...(options?.tabId === undefined ? {} : { tabId: options.tabId }),
      action,
      ...(params === undefined ? {} : { params: { ...params } }),
    });
    if (!sent) {
      pendingActions.delete(id);
      yield* Effect.logWarning("Dropped browser extension action because outbox is full", {
        action,
      });
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        pendingActions.delete(id);
      },
    );
  });

  const sendCdp = Effect.fn("BrowserExtensionHub.sendCdp")(function* (
    tabId: number,
    method: string,
    params?: unknown,
    options?: { readonly sessionId?: string; readonly timeoutMs?: number },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    const tab = tabs.get(tabId);
    if (tab === undefined) return yield* new BrowserExtensionRpcError(TARGET_CLOSED);
    if (isDeniedCdpSessionCommand(method, params, tabOriginOf(tab))) {
      return yield* new BrowserExtensionRpcError(NOT_ALLOWED);
    }
    if (pendingCommandCount() >= MAX_PENDING_COMMANDS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    if (isMutatingCdpCommand(method)) dirtyTabs.add(tabId);
    const id = nextId++;
    const deferred = yield* Deferred.make<unknown, BrowserExtensionRpcError>();
    pending.set(id, {
      tabId,
      reply: (reply) => {
        Deferred.doneUnsafe(
          deferred,
          reply.error === undefined
            ? Effect.succeed(reply.result)
            : Effect.fail(new BrowserExtensionRpcError(reply.error)),
        );
      },
    });
    const sent = toExtension({
      type: "cdp",
      id,
      tabId,
      ...(options?.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      method,
      ...(params === undefined ? {} : { params }),
    });
    if (!sent) {
      pending.delete(id);
      yield* Effect.logWarning("Dropped browser extension CDP command because outbox is full", {
        method,
        tabId,
      });
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        pending.delete(id);
      },
    );
  });

  const createTab = Effect.fn("BrowserExtensionHub.createTab")(function* (
    url: string,
    options?: { readonly active?: boolean; readonly timeoutMs?: number },
  ) {
    const trimmed = url.trim();
    const normalizedUrl = trimmed.length === 0 ? "about:blank" : trimmed;
    if (!isAllowedNavigationUrl(normalizedUrl)) {
      return yield* new BrowserExtensionRpcError(NOT_ALLOWED);
    }
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<BrowserExtensionTab, BrowserExtensionRpcError>();
    creates.set(requestId, {
      done: (result) => {
        const tabId = result.tab?.tabId ?? result.tabId;
        if (result.error !== undefined || tabId === undefined) {
          Deferred.doneUnsafe(
            deferred,
            Effect.fail(
              new BrowserExtensionRpcError({
                code: -32000,
                message: result.error ?? "Failed to create tab.",
              }),
            ),
          );
          return;
        }
        const resolved = result.tab ?? tabs.get(tabId) ?? { tabId, url: normalizedUrl, title: "" };
        Deferred.doneUnsafe(deferred, Effect.succeed(resolved));
      },
    });
    const sent = toExtension({
      type: "createTab",
      requestId,
      url: normalizedUrl,
      ...(options?.active === undefined ? {} : { active: options.active }),
    });
    if (!sent) {
      creates.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension createTab because outbox is full");
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        creates.delete(requestId);
      },
    );
  });

  const createTabs = Effect.fn("BrowserExtensionHub.createTabs")(function* (
    urls: ReadonlyArray<string>,
    options?: {
      readonly active?: boolean | undefined;
      readonly waitUntil?: "none" | "domcontentloaded" | "load" | undefined;
      readonly timeoutMs?: number | undefined;
    },
  ) {
    const normalizedUrls: Array<string> = [];
    for (const rawUrl of urls) {
      const trimmed = rawUrl.trim();
      const normalized = trimmed.length === 0 ? "about:blank" : trimmed;
      if (!isAllowedNavigationUrl(normalized)) {
        return yield* new BrowserExtensionRpcError(NOT_ALLOWED);
      }
      normalizedUrls.push(normalized);
    }
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (normalizedUrls.length === 0) return [] as ReadonlyArray<CreateTabBatchResult>;
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<
      ReadonlyArray<CreateTabBatchResult>,
      BrowserExtensionRpcError
    >();
    createsBatch.set(requestId, deferred);
    const hasWaitUntil = options?.waitUntil !== undefined && options.waitUntil !== "none";
    const awaitTimeoutMs =
      options?.timeoutMs !== undefined
        ? hasWaitUntil
          ? options.timeoutMs + Math.min(5_000, Math.max(50, Math.floor(options.timeoutMs / 4)))
          : options.timeoutMs
        : hasWaitUntil
          ? DEFAULT_CREATE_TABS_WAIT_TIMEOUT_MS
          : DEFAULT_COMMAND_TIMEOUT_MS;
    const sent = toExtension({
      type: "createTabs",
      requestId,
      urls: normalizedUrls,
      ...(options?.active === undefined ? {} : { active: options.active }),
      ...(options?.waitUntil === undefined ? {} : { waitUntil: options.waitUntil }),
      ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
    if (!sent) {
      createsBatch.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension createTabs because outbox is full");
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(deferred, awaitTimeoutMs, () => {
      createsBatch.delete(requestId);
    });
  });

  const closeTab = Effect.fn("BrowserExtensionHub.closeTab")(function* (
    tabId: number,
    options?: { readonly timeoutMs?: number },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<boolean, BrowserExtensionRpcError>();
    closes.set(requestId, {
      done: (result) => {
        Deferred.doneUnsafe(
          deferred,
          result.error !== undefined
            ? Effect.fail(new BrowserExtensionRpcError({ code: -32000, message: result.error }))
            : Effect.succeed(result.closed),
        );
      },
    });
    const sent = toExtension({ type: "closeTab", requestId, tabId });
    if (!sent) {
      closes.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension closeTab because outbox is full", {
        tabId,
      });
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        closes.delete(requestId);
      },
    );
  });

  const closeTabs = Effect.fn("BrowserExtensionHub.closeTabs")(function* (
    tabIds: ReadonlyArray<number>,
    options?: { readonly timeoutMs?: number | undefined },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (tabIds.length === 0) return [] as ReadonlyArray<CloseTabBatchResult>;
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<
      ReadonlyArray<CloseTabBatchResult>,
      BrowserExtensionRpcError
    >();
    closesBatch.set(requestId, deferred);
    const sent = toExtension({ type: "closeTabs", requestId, tabIds: [...tabIds] });
    if (!sent) {
      closesBatch.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension closeTabs because outbox is full");
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        closesBatch.delete(requestId);
      },
    );
  });

  const unshareTab = Effect.fn("BrowserExtensionHub.unshareTab")(function* (
    tabId: number,
    options?: { readonly timeoutMs?: number | undefined },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<boolean, BrowserExtensionRpcError>();
    unshares.set(requestId, deferred);
    const sent = toExtension({ type: "unshareTab", requestId, tabId });
    if (!sent) {
      unshares.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension unshareTab because outbox is full", {
        tabId,
      });
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        unshares.delete(requestId);
      },
    );
  });

  const setPaused = Effect.fn("BrowserExtensionHub.setPaused")(function* (nextPaused: boolean) {
    if (!extension) return false;
    const sent = toExtension({ type: "setPaused", paused: nextPaused });
    if (!sent) return paused;
    if (paused !== nextPaused) {
      paused = nextPaused;
      yield* emitState;
    }
    return paused;
  });

  const sendServerState = (updateAvailable: boolean) =>
    Effect.sync(() => toExtension({ type: "serverState", updateAvailable }));

  const focusTab = Effect.fn("BrowserExtensionHub.focusTab")(function* (
    tabId: number,
    options?: { readonly focusWindow?: boolean; readonly timeoutMs?: number },
  ) {
    if (!extension) return yield* new BrowserExtensionRpcError(DISCONNECTED);
    if (pendingTabOpCount() >= MAX_PENDING_TAB_OPS) {
      return yield* new BrowserExtensionRpcError(QUEUE_FULL);
    }
    const requestId = String(nextId++);
    const deferred = yield* Deferred.make<void, BrowserExtensionRpcError>();
    activates.set(requestId, {
      done: (result) => {
        Deferred.doneUnsafe(
          deferred,
          result.error !== undefined
            ? Effect.fail(new BrowserExtensionRpcError({ code: -32000, message: result.error }))
            : Effect.void,
        );
      },
    });
    const sent = toExtension({
      type: "activateTab",
      requestId,
      tabId,
      ...(options?.focusWindow === undefined ? {} : { focusWindow: options.focusWindow }),
    });
    if (!sent) {
      activates.delete(requestId);
      yield* Effect.logWarning("Dropped browser extension focusTab because outbox is full", {
        tabId,
      });
      return yield* new BrowserExtensionRpcError(OUTBOX_FULL);
    }
    return yield* awaitWithTimeout(
      deferred,
      options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
      () => {
        activates.delete(requestId);
      },
    );
  });

  const reloadExtension = Effect.sync(() => toExtension({ type: "reloadExtension" }));

  const isConnected = Effect.sync(() => extension !== undefined);

  const isPaused = Effect.sync(() => extension !== undefined && paused);

  const getTab = (tabId: number) => Effect.sync(() => tabs.get(tabId));

  const listTabs = Effect.sync(sortedTabs);

  const status = Effect.sync(snapshot);

  const statusChanges: Stream.Stream<BrowserExtensionHubState> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(statePubSub);
      stateSubscriberCount += 1;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          stateSubscriberCount = Math.max(0, stateSubscriberCount - 1);
        }),
      );
      const initial = snapshot();
      return Stream.concat(Stream.succeed(initial), Stream.fromSubscription(subscription));
    }),
  );

  const tabRemovedEvents: Stream.Stream<number> = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(tabRemovedPubSub);
      tabRemovedSubscriberCount += 1;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          tabRemovedSubscriberCount = Math.max(0, tabRemovedSubscriberCount - 1);
        }),
      );
      return Stream.fromSubscription(subscription);
    }),
  );

  const revokeExtension = Effect.gen(function* () {
    const changed = drop(BROWSER_EXTENSION_CLOSE.revoked);
    disconnectAllClients();
    yield* flushRemovedTabs;
    if (changed) yield* emitState;
  });

  return BrowserExtensionHub.of({
    attachExtension,
    connectClient,
    status,
    statusChanges,
    tabRemovedEvents,
    isConnected,
    isPaused,
    notifyStateChanged: emitState,
    revokeExtension,
    sendAction,
    sendCdp,
    createTab,
    createTabs,
    closeTab,
    closeTabs,
    unshareTab,
    setPaused,
    sendServerState,
    focusTab,
    reloadExtension,
    getTab,
    listTabs,
  });
});

export const layer = Layer.effect(BrowserExtensionHub, make);
