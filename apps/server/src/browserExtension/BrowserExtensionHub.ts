import {
  BROWSER_EXTENSION_CLOSE,
  type BrowserExtensionClose,
  type BrowserExtensionTab,
  type ExtensionToServer,
  type ServerToExtension,
} from "@t3tools/contracts/browserExtension";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";

import {
  CdpBrowserEmulator,
  type CdpEmulatorHost,
  type CdpError,
  type CdpReply,
  targetIdOf,
} from "./CdpBrowserEmulator.ts";

export interface ExtensionLink {
  readonly receive: (message: ExtensionToServer) => Effect.Effect<void>;
  /** Completes when the hub drops this extension (replaced or pairing revoked); close the socket with it. */
  readonly dropped: Effect.Effect<BrowserExtensionClose>;
}

export interface CdpClient {
  readonly receive: (raw: string) => Effect.Effect<void>;
}

export class BrowserExtensionHub extends Context.Service<
  BrowserExtensionHub,
  {
    /** One extension at a time; a newer one replaces the old. Closing the scope detaches it. */
    readonly attachExtension: (
      send: (message: ServerToExtension) => Effect.Effect<void>,
    ) => Effect.Effect<ExtensionLink, never, Scope.Scope>;
    readonly connectClient: (
      send: (raw: string) => Effect.Effect<void>,
    ) => Effect.Effect<CdpClient, never, Scope.Scope>;
    readonly status: Effect.Effect<{ readonly connected: boolean; readonly tabCount: number }>;
    /** Drops the attached extension, e.g. after the pairing secret rotated. */
    readonly revokeExtension: Effect.Effect<void>;
  }
>()("t3/browserExtension/BrowserExtensionHub") {}

const DISCONNECTED: CdpError = { code: -32000, message: "Browser extension disconnected." };
const TARGET_CLOSED: CdpError = { code: -32000, message: "Target closed." };

interface Extension {
  readonly outbox: Queue.Queue<ServerToExtension>;
  readonly dropped: Queue.Queue<BrowserExtensionClose>;
}

const sameTab = (a: BrowserExtensionTab, b: BrowserExtensionTab) =>
  a.url === b.url && a.title === b.title;

export const layer = Layer.sync(BrowserExtensionHub, () => {
  let extension: Extension | undefined;
  let nextId = 1;
  const tabs = new Map<number, BrowserExtensionTab>();
  const clients = new Set<CdpBrowserEmulator>();
  const pending = new Map<
    number,
    { readonly tabId: number; readonly owner: object; readonly reply: (r: CdpReply) => void }
  >();
  const creates = new Map<
    string,
    { readonly owner: object; readonly done: (r: CdpReply) => void }
  >();
  /** Page sessions per tab across all clients. */
  const retained = new Map<number, number>();

  const toExtension = (message: ServerToExtension) => {
    if (extension) Queue.offerUnsafe(extension.outbox, message);
  };

  const hostFor = (owner: object): CdpEmulatorHost => ({
    tabs: () => tabs.values(),
    tab: (tabId) => tabs.get(tabId),
    forward: (tabId, sessionId, method, params, reply) => {
      if (!extension) return reply({ error: DISCONNECTED });
      const id = nextId++;
      pending.set(id, { tabId, owner, reply });
      toExtension({
        type: "cdp",
        id,
        tabId,
        ...(sessionId === undefined ? {} : { sessionId }),
        method,
        ...(params === undefined ? {} : { params }),
      });
    },
    createTab: (url, done) => {
      if (!extension) return done({ error: DISCONNECTED });
      const requestId = String(nextId++);
      creates.set(requestId, { owner, done });
      toExtension({ type: "createTab", requestId, url });
    },
    closeTab: (tabId) => toExtension({ type: "closeTab", tabId }),
    activateTab: (tabId) => toExtension({ type: "activateTab", tabId }),
    retainTab: (tabId) => retained.set(tabId, (retained.get(tabId) ?? 0) + 1),
    releaseTab: (tabId) => {
      const count = retained.get(tabId);
      if (count === undefined) return;
      if (count > 1) {
        retained.set(tabId, count - 1);
        return;
      }
      retained.delete(tabId);
      if (tabs.has(tabId)) toExtension({ type: "releaseTab", tabId });
    },
  });

  const putTab = (tab: BrowserExtensionTab) => {
    const known = tabs.get(tab.tabId);
    tabs.set(tab.tabId, tab);
    if (!known) for (const client of clients) client.tabAdded(tab);
    else if (!sameTab(known, tab)) for (const client of clients) client.tabUpdated(tab);
  };

  const removeTab = (tabId: number, error: CdpError) => {
    if (!tabs.delete(tabId)) return;
    retained.delete(tabId);
    for (const [id, entry] of pending) {
      if (entry.tabId !== tabId) continue;
      pending.delete(id);
      entry.reply({ error });
    }
    for (const client of clients) client.tabRemoved(tabId);
  };

  const disconnect = (link: Extension) => {
    if (extension !== link) return;
    extension = undefined;
    for (const tabId of Array.from(tabs.keys())) removeTab(tabId, DISCONNECTED);
    for (const entry of pending.values()) entry.reply({ error: DISCONNECTED });
    pending.clear();
    for (const { done } of creates.values()) done({ error: DISCONNECTED });
    creates.clear();
  };

  const drop = (close: BrowserExtensionClose) => {
    if (!extension) return;
    const link = extension;
    disconnect(link);
    Queue.offerUnsafe(link.dropped, close);
  };

  const receive = (link: Extension, message: ExtensionToServer) => {
    if (extension !== link) return;
    switch (message.type) {
      case "tabs": {
        const current = new Set(message.tabs.map((tab) => tab.tabId));
        for (const tabId of Array.from(tabs.keys())) {
          if (!current.has(tabId)) removeTab(tabId, TARGET_CLOSED);
        }
        for (const tab of message.tabs) putTab(tab);
        return;
      }
      case "tabAdded":
      case "tabUpdated":
        return putTab(message.tab);
      case "tabRemoved":
        return removeTab(message.tabId, TARGET_CLOSED);
      case "cdpResult": {
        const entry = pending.get(message.id);
        if (!entry) return;
        pending.delete(message.id);
        return entry.reply(
          message.error === undefined ? { result: message.result } : { error: message.error },
        );
      }
      case "cdpEvent":
        if (!tabs.has(message.tabId)) return;
        for (const client of clients) {
          client.tabEvent(message.tabId, message.sessionId, message.method, message.params);
        }
        return;
      case "tabCreated": {
        const entry = creates.get(message.requestId);
        if (!entry) return;
        creates.delete(message.requestId);
        return entry.done(
          message.tabId === undefined
            ? { error: { code: -32000, message: message.error ?? "Failed to create tab." } }
            : { result: { targetId: targetIdOf(message.tabId) } },
        );
      }
      case "hello":
        return;
    }
  };

  const drain = <A>(outbox: Queue.Queue<A>, send: (item: A) => Effect.Effect<void>) =>
    Queue.take(outbox).pipe(Effect.flatMap(send), Effect.forever, Effect.forkScoped);

  // Sends go through a queue per peer so a slow socket never blocks the other side and order holds.
  const attachExtension = Effect.fn("BrowserExtensionHub.attachExtension")(function* (
    send: (message: ServerToExtension) => Effect.Effect<void>,
  ) {
    const outbox = yield* Queue.unbounded<ServerToExtension>();
    yield* drain(outbox, send);
    const link: Extension = { outbox, dropped: yield* Queue.bounded<BrowserExtensionClose>(1) };
    drop(BROWSER_EXTENSION_CLOSE.replaced);
    extension = link;
    yield* Effect.addFinalizer(() => Effect.sync(() => disconnect(link)));
    return {
      receive: (message) => Effect.sync(() => receive(link, message)),
      dropped: Queue.take(link.dropped),
    } satisfies ExtensionLink;
  });

  const connectClient = Effect.fn("BrowserExtensionHub.connectClient")(function* (
    send: (raw: string) => Effect.Effect<void>,
  ) {
    const outbox = yield* Queue.unbounded<string>();
    yield* drain(outbox, send);
    const owner = {};
    const client = new CdpBrowserEmulator(hostFor(owner), (frame) => {
      Queue.offerUnsafe(outbox, frame);
    });
    clients.add(client);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clients.delete(client);
        client.close();
        for (const [id, entry] of pending) if (entry.owner === owner) pending.delete(id);
        for (const [id, entry] of creates) if (entry.owner === owner) creates.delete(id);
      }),
    );
    return { receive: (raw) => Effect.sync(() => client.receive(raw)) } satisfies CdpClient;
  });

  const status = Effect.sync(() => ({ connected: extension !== undefined, tabCount: tabs.size }));

  const revokeExtension = Effect.sync(() => drop(BROWSER_EXTENSION_CLOSE.revoked));

  return BrowserExtensionHub.of({ attachExtension, connectClient, status, revokeExtension });
});
