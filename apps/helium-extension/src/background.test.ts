import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  HELIUM_EXTENSION_ID,
  type ExtensionToServer,
  type ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import { encodeBase64Url, proof } from "./proof.ts";

const SECRET = new Uint8Array(32).fill(11);
const PAIRING_CODE = encodeBase64Url(SECRET);
const PORT = 3773;
const POPUP_URL = `chrome-extension://${HELIUM_EXTENSION_ID}/popup.html`;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

const createDeferred = <T = void>(): Deferred<T> => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

class MockChromeEvent<Listener extends (...args: never[]) => unknown> {
  readonly listeners = new Set<Listener>();

  addListener = (listener: Listener): void => {
    this.listeners.add(listener);
  };

  removeListener = (listener: Listener): void => {
    this.listeners.delete(listener);
  };

  emit = (...args: Parameters<Listener>): void => {
    for (const listener of Array.from(this.listeners)) {
      listener(...args);
    }
  };
}

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState: number = FakeWebSocket.OPEN;
  sent: ExtensionToServer[] = [];
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  updateAvailableOnProof: boolean | undefined;

  #waiters: Array<{
    readonly predicate: (msg: ExtensionToServer) => boolean;
    readonly resolve: (msg: ExtensionToServer) => void;
  }> = [];

  constructor(url: string, updateAvailableOnProof?: boolean) {
    this.url = url;
    this.updateAvailableOnProof = updateAvailableOnProof;
    const port = Number(new URL(url).port);
    if (port === PORT) {
      queueMicrotask(() => {
        this.receiveRaw({ type: "challenge", nonce: "bg-test-nonce" });
      });
    } else {
      queueMicrotask(() => this.serverClose(1006));
    }
  }

  send(raw: string): void {
    const message = JSON.parse(raw) as ExtensionToServer;
    this.sent.push(message);

    if (message.type === "hello") {
      void proof(SECRET, "server", PORT, message.nonce).then((serverProof) => {
        this.receiveRaw({
          type: "serverProof",
          proof: serverProof,
          ...(this.updateAvailableOnProof === undefined
            ? {}
            : { updateAvailable: this.updateAvailableOnProof }),
        });
      });
    } else if (message.type === "ping") {
      queueMicrotask(() => {
        if (this.readyState === FakeWebSocket.OPEN) {
          this.receiveRaw({
            type: "pong",
            ...(message.ts === undefined ? {} : { ts: message.ts }),
          });
        }
      });
    }

    for (let i = this.#waiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.#waiters[i]!;
      if (waiter.predicate(message)) {
        this.#waiters.splice(i, 1);
        waiter.resolve(message);
      }
    }
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }

  receive(message: ServerToExtension): void {
    this.receiveRaw(message);
  }

  receiveRaw(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  serverClose(code: number): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code });
  }

  waitFor<T extends ExtensionToServer>(
    predicate: (msg: ExtensionToServer) => msg is T,
    fromIndex = 0,
  ): Promise<T> {
    for (let i = fromIndex; i < this.sent.length; i += 1) {
      const candidate = this.sent[i]!;
      if (predicate(candidate)) return Promise.resolve(candidate);
    }
    return new Promise<T>((resolve) => {
      this.#waiters.push({
        predicate,
        resolve: (msg) => resolve(msg as T),
      });
    });
  }
}

interface HarnessOptions {
  readonly tabs?: chrome.tabs.Tab[];
  readonly groups?: chrome.tabGroups.TabGroup[];
  readonly windows?: chrome.windows.Window[];
  readonly localStorage?: Record<string, unknown>;
  readonly sessionStorage?: Record<string, unknown>;
  readonly updateAvailableOnProof?: boolean;
  readonly onDebuggerAttach?: (target: chrome.debugger.Debuggee, version: string) => Promise<void>;
  readonly onDebuggerDetach?: (target: chrome.debugger.Debuggee) => Promise<void>;
  readonly onDebuggerSendCommand?: (
    target: chrome.debugger.Debuggee,
    method: string,
    params?: unknown,
  ) => Promise<unknown>;
  readonly onExecuteScript?: (
    injection: Record<string, unknown>,
  ) => Promise<Array<{ frameId: number; result?: unknown }>>;
  readonly onCaptureVisibleTab?: (
    windowId?: number,
    options?: { format?: "jpeg" | "png"; quality?: number },
  ) => Promise<string>;
}

const makeStorageArea = (data: Record<string, unknown>) => ({
  get: vi.fn(async (keys?: string | ReadonlyArray<string> | null) => {
    if (keys === undefined || keys === null) return { ...data };
    const list = typeof keys === "string" ? [keys] : keys;
    const out: Record<string, unknown> = {};
    for (const key of list) {
      if (key in data) out[key] = data[key];
    }
    return out;
  }),
  set: vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(data, items);
  }),
  remove: vi.fn(async (keys: string | ReadonlyArray<string>) => {
    const list = typeof keys === "string" ? [keys] : keys;
    for (const key of list) delete data[key];
  }),
  clear: vi.fn(async () => {
    for (const key of Object.keys(data)) delete data[key];
  }),
});

let activeCleanups: Array<() => Promise<void>> = [];

const runActiveCleanups = async () => {
  const cleanups = activeCleanups;
  activeCleanups = [];
  for (const cleanup of cleanups) {
    await cleanup();
  }
};

const bootBackground = async (options: HarnessOptions = {}) => {
  await runActiveCleanups();
  vi.resetModules();

  const tabs: chrome.tabs.Tab[] = (options.tabs ?? []).map((t) => ({ ...t }));
  const groups: chrome.tabGroups.TabGroup[] = (options.groups ?? []).map((g) => ({ ...g }));
  const windows: chrome.windows.Window[] = (options.windows ?? [{ id: 1, type: "normal" }]).map(
    (w) => ({ ...w }),
  );
  const localData: Record<string, unknown> = {
    pairingSecret: PAIRING_CODE,
    lastPort: PORT,
    ...options.localStorage,
  };
  const sessionData: Record<string, unknown> = { ...options.sessionStorage };

  let nextTabId = 500;
  let nextGroupId = 50;
  let nextWindowId = 20;

  const events = {
    runtimeOnMessage: new MockChromeEvent<
      (
        message: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void
    >(),
    runtimeOnInstalled: new MockChromeEvent<(details: { reason: string }) => void>(),
    runtimeOnStartup: new MockChromeEvent<() => void>(),
    tabsOnCreated: new MockChromeEvent<(tab: chrome.tabs.Tab) => void>(),
    tabsOnUpdated: new MockChromeEvent<
      (tabId: number, changeInfo: chrome.tabs.TabChangeInfo, tab: chrome.tabs.Tab) => void
    >(),
    tabsOnRemoved: new MockChromeEvent<
      (tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void
    >(),
    tabsOnReplaced: new MockChromeEvent<(addedTabId: number, removedTabId: number) => void>(),
    tabsOnActivated: new MockChromeEvent<(info: { tabId: number; windowId: number }) => void>(),
    tabsOnAttached: new MockChromeEvent<
      (tabId: number, info: { newWindowId: number; newPosition: number }) => void
    >(),
    tabsOnMoved: new MockChromeEvent<
      (tabId: number, info: { windowId: number; fromIndex: number; toIndex: number }) => void
    >(),
    tabGroupsOnCreated: new MockChromeEvent<(group: chrome.tabGroups.TabGroup) => void>(),
    tabGroupsOnUpdated: new MockChromeEvent<(group: chrome.tabGroups.TabGroup) => void>(),
    tabGroupsOnRemoved: new MockChromeEvent<(group: chrome.tabGroups.TabGroup) => void>(),
    debuggerOnEvent: new MockChromeEvent<
      (source: chrome.debugger.Debuggee, method: string, params?: unknown) => void
    >(),
    debuggerOnDetach: new MockChromeEvent<
      (source: chrome.debugger.Debuggee, reason: string) => void
    >(),
    storageOnChanged: new MockChromeEvent<
      (changes: Record<string, chrome.storage.StorageChange>, area: "local" | "session") => void
    >(),
    alarmsOnAlarm: new MockChromeEvent<(alarm: chrome.alarms.Alarm) => void>(),
    contextMenusOnClicked: new MockChromeEvent<
      (info: chrome.contextMenus.OnClickData, tab?: chrome.tabs.Tab) => void
    >(),
    commandsOnCommand: new MockChromeEvent<(command: string, tab?: chrome.tabs.Tab) => void>(),
  };

  const debuggerAttach = vi.fn(async (target: chrome.debugger.Debuggee, version: string) => {
    if (options.onDebuggerAttach) {
      await options.onDebuggerAttach(target, version);
    }
  });
  const debuggerDetach = vi.fn(async (target: chrome.debugger.Debuggee) => {
    if (options.onDebuggerDetach) {
      await options.onDebuggerDetach(target);
    }
  });
  const debuggerSendCommand = vi.fn(
    async (target: chrome.debugger.Debuggee, method: string, params?: unknown) => {
      if (options.onDebuggerSendCommand) {
        return options.onDebuggerSendCommand(target, method, params);
      }
      return {};
    },
  );

  const tabsCreate = vi.fn(async (props: { url?: string; active?: boolean; windowId?: number }) => {
    const created: chrome.tabs.Tab = {
      id: nextTabId++,
      windowId: props.windowId ?? windows[0]?.id ?? 1,
      groupId: -1,
      url: props.url ?? "about:blank",
      title: "",
      active: props.active ?? false,
      status: "complete",
      index: tabs.length,
    };
    tabs.push(created);
    return { ...created };
  });
  const tabsGroup = vi.fn(
    async (opts: {
      tabIds: number | number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }) => {
      const ids = Array.isArray(opts.tabIds) ? opts.tabIds : [opts.tabIds];
      let groupId = opts.groupId;
      if (groupId === undefined) {
        groupId = nextGroupId++;
        groups.push({
          id: groupId,
          windowId: opts.createProperties?.windowId ?? 1,
          title: "",
        });
      }
      for (const tab of tabs) {
        if (tab.id !== undefined && ids.includes(tab.id)) tab.groupId = groupId;
      }
      return groupId;
    },
  );
  const tabsUngroup = vi.fn(async (tabIds: number | number[]) => {
    const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
    for (const tab of tabs) {
      if (tab.id !== undefined && ids.includes(tab.id)) tab.groupId = -1;
    }
  });
  const tabsRemove = vi.fn(async (tabIds: number | number[]) => {
    const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
    for (let i = tabs.length - 1; i >= 0; i -= 1) {
      const id = tabs[i]?.id;
      if (id !== undefined && ids.includes(id)) tabs.splice(i, 1);
    }
  });
  const tabsUpdate = vi.fn(async (tabId: number, props: { active?: boolean; url?: string }) => {
    const found = tabs.find((t) => t.id === tabId);
    if (!found) return undefined;
    if (props.active === true) {
      for (const candidate of tabs) {
        if (candidate.windowId === found.windowId) {
          candidate.active = candidate.id === tabId;
        }
      }
    } else if (props.active === false) {
      found.active = false;
    }
    if (props.url !== undefined) found.url = props.url;
    return { ...found };
  });
  const tabsGoBack = vi.fn(async () => undefined);
  const tabsGoForward = vi.fn(async () => undefined);
  const captureVisibleTab = vi.fn(
    async (windowId?: number, opts?: { format?: "jpeg" | "png"; quality?: number }) => {
      if (options.onCaptureVisibleTab) return options.onCaptureVisibleTab(windowId, opts);
      const mime = opts?.format === "png" ? "image/png" : "image/jpeg";
      return `data:${mime};base64,AAAA`;
    },
  );
  const windowsGetLastFocused = vi.fn(async () => {
    const normal = windows.find((w) => w.type === "normal");
    if (!normal) throw new Error("No last-focused window");
    return normal;
  });
  const windowsCreate = vi.fn(
    async (createData?: { url?: string | string[]; focused?: boolean; type?: string }) => {
      const windowId = nextWindowId++;
      const url = Array.isArray(createData?.url)
        ? (createData.url[0] ?? "about:blank")
        : (createData?.url ?? "about:blank");
      const createdTab: chrome.tabs.Tab = {
        id: nextTabId++,
        windowId,
        groupId: -1,
        url,
        title: "",
        active: createData?.focused ?? false,
        status: "complete",
        index: 0,
      };
      tabs.push(createdTab);
      const createdWindow: chrome.windows.Window = {
        id: windowId,
        type: createData?.type ?? "normal",
        focused: createData?.focused ?? false,
        tabs: [createdTab],
      };
      windows.push(createdWindow);
      return createdWindow;
    },
  );
  const executeScript = vi.fn(async (injection: Record<string, unknown>) => {
    if (options.onExecuteScript) return options.onExecuteScript(injection);
    if ("files" in injection) return [{ frameId: 0, result: undefined }];
    return [{ frameId: 0, result: { __amblyOk: true, value: { ok: true } } }];
  });
  const actionSetBadgeText = vi.fn(async () => undefined);
  const runtimeReload = vi.fn();

  const mockChrome = {
    runtime: {
      id: HELIUM_EXTENSION_ID,
      getManifest: () => ({ version: "0.2.0", name: "Ambly" }),
      getURL: (path: string) => `chrome-extension://${HELIUM_EXTENSION_ID}/${path}`,
      reload: runtimeReload,
      sendMessage: vi.fn(async () => undefined),
      onMessage: events.runtimeOnMessage,
      onInstalled: events.runtimeOnInstalled,
      onStartup: events.runtimeOnStartup,
    },
    storage: {
      local: makeStorageArea(localData),
      session: makeStorageArea(sessionData),
      onChanged: events.storageOnChanged,
    },
    alarms: {
      create: vi.fn(async () => undefined),
      clear: vi.fn(async () => true),
      onAlarm: events.alarmsOnAlarm,
    },
    tabs: {
      query: vi.fn(async (info: { windowId?: number; groupId?: number; active?: boolean }) =>
        tabs
          .filter((t) => {
            if (info.windowId !== undefined && t.windowId !== info.windowId) return false;
            if (info.groupId !== undefined && t.groupId !== info.groupId) return false;
            if (info.active !== undefined && Boolean(t.active) !== info.active) return false;
            return true;
          })
          .map((t) => ({ ...t })),
      ),
      get: vi.fn(async (tabId: number) => {
        const found = tabs.find((t) => t.id === tabId);
        if (!found) throw new Error(`No tab with id: ${tabId}`);
        return { ...found };
      }),
      create: tabsCreate,
      duplicate: vi.fn(async (tabId: number) => {
        const src = tabs.find((t) => t.id === tabId);
        if (!src) return undefined;
        // Chrome activates duplicated tabs by default.
        for (const t of tabs) {
          if (t.windowId === src.windowId) t.active = false;
        }
        const copy: chrome.tabs.Tab = { ...src, id: nextTabId++, groupId: -1, active: true };
        tabs.push(copy);
        return { ...copy };
      }),
      remove: tabsRemove,
      update: tabsUpdate,
      reload: vi.fn(async () => undefined),
      goBack: tabsGoBack,
      goForward: tabsGoForward,
      group: tabsGroup,
      ungroup: tabsUngroup,
      captureVisibleTab,
      onCreated: events.tabsOnCreated,
      onUpdated: events.tabsOnUpdated,
      onRemoved: events.tabsOnRemoved,
      onReplaced: events.tabsOnReplaced,
      onActivated: events.tabsOnActivated,
      onAttached: events.tabsOnAttached,
      onMoved: events.tabsOnMoved,
    },
    tabGroups: {
      query: vi.fn(async (info: { windowId?: number; title?: string }) =>
        groups
          .filter((g) => {
            if (info.windowId !== undefined && g.windowId !== info.windowId) return false;
            if (info.title !== undefined && g.title !== info.title) return false;
            return true;
          })
          .map((g) => ({ ...g })),
      ),
      update: vi.fn(async (groupId: number, props: { title?: string; color?: string }) => {
        const found = groups.find((g) => g.id === groupId);
        if (!found) return undefined;
        if (props.title !== undefined) found.title = props.title;
        if (props.color !== undefined) found.color = props.color;
        return { ...found };
      }),
      onCreated: events.tabGroupsOnCreated,
      onUpdated: events.tabGroupsOnUpdated,
      onRemoved: events.tabGroupsOnRemoved,
    },
    windows: {
      getLastFocused: windowsGetLastFocused,
      getAll: vi.fn(async () => [...windows]),
      create: windowsCreate,
      update: vi.fn(async (windowId: number) => ({ id: windowId, focused: true })),
    },
    scripting: {
      executeScript,
    },
    contextMenus: {
      create: vi.fn(() => "ambly-toggle-share-tab"),
      removeAll: vi.fn(async () => undefined),
      onClicked: events.contextMenusOnClicked,
    },
    commands: {
      getAll: vi.fn(async () => []),
      onCommand: events.commandsOnCommand,
    },
    debugger: {
      attach: debuggerAttach,
      detach: debuggerDetach,
      sendCommand: debuggerSendCommand,
      getTargets: vi.fn(async () => []),
      onEvent: events.debuggerOnEvent,
      onDetach: events.debuggerOnDetach,
    },
    action: {
      setBadgeText: actionSetBadgeText,
      setBadgeBackgroundColor: vi.fn(async () => undefined),
      setBadgeTextColor: vi.fn(async () => undefined),
      setTitle: vi.fn(async () => undefined),
    },
  };

  let connectedSocket: FakeWebSocket | undefined;
  const socketReady = createDeferred<FakeWebSocket>();
  let onRevokedStatus: (() => void) | undefined;

  const originalSessionSet = mockChrome.storage.session.set;
  mockChrome.storage.session.set = vi.fn(async (items: Record<string, unknown>) => {
    await originalSessionSet(items);
    const statusObj = items["status"] as { state?: string } | undefined;
    if (statusObj?.state === "revoked") onRevokedStatus?.();
  });

  class TrackingWebSocket extends FakeWebSocket {
    constructor(url: string) {
      super(url, options.updateAvailableOnProof);
      if (Number(new URL(url).port) === PORT && connectedSocket === undefined) {
        connectedSocket = this;
        socketReady.resolve(this);
      }
    }
  }

  vi.stubGlobal("chrome", mockChrome);
  vi.stubGlobal("WebSocket", TrackingWebSocket);

  await import("./background.ts");

  const socket = await socketReady.promise;
  activeCleanups.push(async () => {
    const done = createDeferred<void>();
    onRevokedStatus = done.resolve;
    socket.serverClose(4002);
    await done.promise;
    await Promise.resolve();
    await Promise.resolve();
  });
  const initialTabsMsg = await socket.waitFor(
    (msg): msg is Extract<ExtensionToServer, { type: "tabs" }> => msg.type === "tabs",
  );

  const sendRuntimeMessage = (
    message: Record<string, unknown>,
    sender: chrome.runtime.MessageSender = { id: HELIUM_EXTENSION_ID, url: POPUP_URL },
  ) =>
    new Promise<unknown>((resolve) => {
      for (const listener of Array.from(events.runtimeOnMessage.listeners)) {
        const handled = listener(message, sender, resolve);
        if (handled === true) return;
      }
      resolve(undefined);
    });

  return {
    socket,
    initialTabsMsg,
    events,
    tabs,
    groups,
    windows,
    localData,
    sessionData,
    sendRuntimeMessage,
    mocks: {
      debuggerAttach,
      debuggerDetach,
      debuggerSendCommand,
      tabsCreate,
      tabsGroup,
      tabsUngroup,
      tabsRemove,
      tabsUpdate,
      tabsGoBack,
      tabsGoForward,
      captureVisibleTab,
      windowsGetLastFocused,
      windowsCreate,
      executeScript,
      actionSetBadgeText,
      runtimeReload,
    },
  };
};

afterEach(async () => {
  await runActiveCleanups();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const AMBLY_GROUP: chrome.tabGroups.TabGroup = { id: 1, windowId: 1, title: "Ambly" };
const makeTab = (
  id: number,
  url: string,
  overrides: Partial<chrome.tabs.Tab> = {},
): chrome.tabs.Tab => ({
  id,
  windowId: 1,
  groupId: 1,
  url,
  title: `Tab ${id}`,
  active: id === 10,
  status: "complete",
  index: id - 10,
  ...overrides,
});

describe("helium-extension background", () => {
  it("lazily attaches chrome.debugger: announces Ambly-group tabs without attaching", async () => {
    const { initialTabsMsg, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/"), makeTab(11, "https://docs.example.com/")],
    });

    expect(initialTabsMsg.tabs.map((t) => t.tabId)).toEqual([10, 11]);
    expect(mocks.debuggerAttach).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent chrome.debugger.attach calls and bounds Network.enable buffer sizes to 0", async () => {
    const attachStarted = createDeferred<void>();
    const attachGate = createDeferred<void>();
    const { socket, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/")],
      onDebuggerAttach: async () => {
        attachStarted.resolve();
        await attachGate.promise;
      },
      onDebuggerSendCommand: async (_target, method) => ({ method }),
    });

    const cursor = socket.sent.length;
    socket.receive({
      type: "cdp",
      id: 1,
      tabId: 10,
      method: "Runtime.evaluate",
      params: { expression: "1" },
    });
    socket.receive({ type: "cdp", id: 2, tabId: 10, method: "DOM.getDocument" });

    await attachStarted.promise;
    expect(mocks.debuggerAttach).toHaveBeenCalledTimes(1);

    attachGate.resolve();
    const res1 = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 1,
      cursor,
    );
    const res2 = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 2,
      cursor,
    );

    expect(res1.result).toEqual({ method: "Runtime.evaluate" });
    expect(res2.result).toEqual({ method: "DOM.getDocument" });
    expect(mocks.debuggerAttach).toHaveBeenCalledTimes(1);
    expect(mocks.debuggerSendCommand).toHaveBeenCalledWith({ tabId: 10 }, "Network.enable", {
      maxTotalBufferSize: 0,
      maxResourceBufferSize: 0,
    });
  });

  it("canceled_by_user synchronously pauses, persists pause to local storage, unshares immediately, and ungroups ALL Ambly tabs", async () => {
    const detachStarted = createDeferred<void>();
    const finishDetach = createDeferred<void>();
    const { socket, events, localData, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/"), makeTab(11, "https://other.example/")],
      onDebuggerDetach: async () => {
        detachStarted.resolve();
        await finishDetach.promise;
      },
    });

    const cursor1 = socket.sent.length;
    socket.receive({ type: "cdp", id: 1, tabId: 10, method: "Runtime.evaluate" });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 1,
      cursor1,
    );

    const cursor2 = socket.sent.length;
    socket.receive({ type: "releaseTab", tabId: 10 });
    await detachStarted.promise;

    events.debuggerOnDetach.emit({ tabId: 10 }, "canceled_by_user");

    // Synchronously paused + unshared before releaseTab even resolves!
    expect(localData["paused"]).toBe(true);
    const sentAfterCancel = socket.sent.slice(cursor2);
    expect(sentAfterCancel).toContainEqual({ type: "state", paused: true });
    expect(sentAfterCancel).toContainEqual({ type: "tabRemoved", tabId: 10 });
    expect(sentAfterCancel).toContainEqual({ type: "tabRemoved", tabId: 11 });

    // Queued CDP immediately rejected as paused.
    const c3 = socket.sent.length;
    socket.receive({ type: "cdp", id: 99, tabId: 11, method: "Runtime.evaluate" });
    const rejected = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 99,
      c3,
    );
    expect(rejected.error?.message).toContain("paused");

    finishDetach.resolve();
    await vi.waitFor(() => {
      expect(mocks.tabsUngroup).toHaveBeenCalledWith([10, 11]);
    });
  });

  it("short-circuits repeat failed debugger attaches via failedAt and recovers on reload", async () => {
    let allowAttach = false;
    const { socket, events, tabs, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/")],
      onDebuggerAttach: async () => {
        if (!allowAttach) throw new Error("Another debugger is attached");
      },
      onDebuggerSendCommand: async (_target, method) => ({ ok: method }),
    });

    const c1 = socket.sent.length;
    socket.receive({ type: "cdp", id: 1, tabId: 10, method: "Runtime.evaluate" });
    const failed1 = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 1,
      c1,
    );
    expect(failed1.error?.message).toContain("close Chrome DevTools");
    const callsAfterFirst = mocks.debuggerAttach.mock.calls.length;

    // Second attempt on same URL short-circuits via failedAt without hammering attach.
    const c2 = socket.sent.length;
    socket.receive({ type: "cdp", id: 2, tabId: 10, method: "Runtime.evaluate" });
    const failed2 = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 2,
      c2,
    );
    expect(failed2.error?.message).toContain("close Chrome DevTools");
    expect(mocks.debuggerAttach.mock.calls.length).toBe(callsAfterFirst);

    // Reload emits status === "loading" (clearing failedAt); subsequent CDP call attaches cleanly.
    allowAttach = true;
    const reloadedTab = { ...tabs[0]!, status: "loading" };
    events.tabsOnUpdated.emit(10, { status: "loading" }, reloadedTab);

    const c3 = socket.sent.length;
    socket.receive({ type: "cdp", id: 3, tabId: 10, method: "Runtime.evaluate" });
    const recovered = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 3,
      c3,
    );
    expect(recovered.error).toBeUndefined();
    expect(recovered.result).toEqual({ ok: "Runtime.evaluate" });
  });

  it("persists pause in chrome.storage.local, detaches debuggers, sends empty tabs, enforces strict sender checks, and survives reload", async () => {
    const tab10 = makeTab(10, "https://example.com/");
    const { socket, sendRuntimeMessage, localData, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [tab10],
    });

    // Attach debugger first.
    const c0 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "ensureDebugger", params: {} });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c0,
    );

    // Strict sender check rejects wrong extension ID and non-popup extension URLs.
    expect(await sendRuntimeMessage({ type: "ambly:togglePause" }, { id: "evil-ext" })).toEqual({
      ok: false,
      error: "Unauthorized sender.",
    });
    expect(
      await sendRuntimeMessage(
        { type: "ambly:togglePause" },
        { id: HELIUM_EXTENSION_ID, url: "https://evil.example/" },
      ),
    ).toEqual({ ok: false, error: "Unauthorized sender." });

    // Pause via popup: persists to chrome.storage.local, detaches debugger, emits state + tabs:[].
    const c1 = socket.sent.length;
    const toggleRes = await sendRuntimeMessage({ type: "ambly:togglePause" });
    expect(toggleRes).toEqual({ ok: true, paused: true });
    expect(localData["paused"]).toBe(true);
    expect(mocks.debuggerDetach).toHaveBeenCalledWith({ tabId: 10 });
    expect(mocks.actionSetBadgeText).toHaveBeenCalledWith({ text: "||" });

    const statePaused = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "state" }> => m.type === "state",
      c1,
    );
    const emptyTabs = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabs" }> => m.type === "tabs",
      c1,
    );
    expect(statePaused).toEqual({ type: "state", paused: true });
    expect(emptyTabs).toEqual({ type: "tabs", tabs: [], paused: true });

    // Resume via server setPaused(false) re-reconciles and sends full tabs.
    const c2 = socket.sent.length;
    socket.receive({ type: "setPaused", paused: false });
    const resumedTabs = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabs" }> =>
        m.type === "tabs" && m.paused === false,
      c2,
    );
    expect(resumedTabs.tabs.map((t) => t.tabId)).toEqual([10]);
    expect(localData["paused"]).toBe(false);

    // Content script on shared tab with valid sender.id can request ambly:pause, cannot toggle.
    expect(
      await sendRuntimeMessage(
        { type: "ambly:togglePause" },
        { id: HELIUM_EXTENSION_ID, tab: tab10 },
      ),
    ).toEqual({ ok: false, error: "Unauthorized sender." });
    expect(
      await sendRuntimeMessage({ type: "ambly:pause" }, { id: HELIUM_EXTENSION_ID, tab: tab10 }),
    ).toEqual({ ok: true, paused: true });

    // Reloading extension with paused:true in localStorage keeps it paused and sends tabs:[].
    const rebooted = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [tab10],
      localStorage: { paused: true },
    });
    expect(rebooted.initialTabsMsg).toEqual({ type: "tabs", tabs: [], paused: true });
  });

  it("isolates blockedDomains completely: unshares & detaches on update, checks live tabs, drops ExtraInfo, redacts URLs, and blocks back/forward landing", async () => {
    const { socket, events, tabs, sendRuntimeMessage, localData, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [
        makeTab(10, "https://sub.bank.example.com/vault"),
        makeTab(11, "https://allowed.example/start"),
      ],
    });

    // Attach debugger to tab 10 first.
    const c0 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "ensureDebugger", params: {} });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c0,
    );

    // Adding bank.example.com to blockedDomains immediately unshares tab 10 & detaches debugger.
    const c1 = socket.sent.length;
    const setRes = await sendRuntimeMessage({
      type: "ambly:setBlockedDomains",
      domains: ["  https://Bank.Example.com/login  ", "*.secret.test", ""],
    });
    expect(setRes).toEqual({
      ok: true,
      blockedDomains: ["bank.example.com", "secret.test"],
    });
    expect(localData["blockedDomains"]).toEqual(["bank.example.com", "secret.test"]);
    const removed10 = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabRemoved" }> =>
        m.type === "tabRemoved" && m.tabId === 10,
      c1,
    );
    expect(removed10.tabId).toBe(10);
    expect(mocks.debuggerDetach).toHaveBeenCalledWith({ tabId: 10 });

    // Live chrome.tabs.get check catches a tab navigating to a blocked domain via pendingUrl before tabs.onUpdated.
    tabs[1]!.pendingUrl = "https://api.secret.test/oauth";
    const c2 = socket.sent.length;
    socket.receive({ type: "cdp", id: 2, tabId: 11, method: "Runtime.evaluate" });
    const liveBlocked = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 2,
      c2,
    );
    expect(liveBlocked.error?.message).toContain("Domain is blocked");
    delete tabs[1]!.pendingUrl;

    // Re-boot fresh with tab 11 allowed to test back() landing on blocked domain + ExtraInfo drop + URL redaction.
    const fresh = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(11, "https://allowed.example/start")],
      localStorage: { blockedDomains: ["bank.example.com"] },
    });

    // Enable watching on tab 11.
    fresh.socket.receive({ type: "setTabWatching", tabId: 11, watching: true });
    await vi.waitFor(() => {
      expect(fresh.mocks.debuggerAttach).toHaveBeenCalledWith({ tabId: 11 }, "1.3");
    });

    // Emit ExtraInfo (must be dropped before cdpEvent), sub-session event (ignored in buffers), and long/secret URL.
    const c3 = fresh.socket.sent.length;
    fresh.events.debuggerOnEvent.emit({ tabId: 11 }, "Network.requestWillBeSentExtraInfo", {
      headers: { Cookie: "secret=1" },
    });
    fresh.events.debuggerOnEvent.emit(
      { tabId: 11, sessionId: "child-session" },
      "Runtime.consoleAPICalled",
      { type: "log", args: [{ value: "from-child-session" }] },
    );
    fresh.events.debuggerOnEvent.emit({ tabId: 11 }, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ value: "x".repeat(5_000) }],
    });
    fresh.events.debuggerOnEvent.emit({ tabId: 11 }, "Network.requestWillBeSent", {
      requestId: "r-secret",
      request: {
        url: `https://allowed.example/cb?token=supersecret&q=${"a".repeat(2_500)}`,
        method: "GET",
        headers: { Authorization: "Bearer secret", "X-Custom": "ok" },
      },
    });
    await Promise.resolve();

    const forwardedEvents = fresh.socket.sent.slice(c3).filter((m) => m.type === "cdpEvent");
    expect(forwardedEvents.some((e) => e.method === "Network.requestWillBeSentExtraInfo")).toBe(
      false,
    );
    expect(forwardedEvents.some((e) => e.method === "Network.requestWillBeSent")).toBe(true);

    const c4 = fresh.socket.sent.length;
    fresh.socket.receive({
      type: "action",
      id: 20,
      tabId: 11,
      action: "getBuffers",
      params: { kind: "both" },
    });
    const buffersRes = await fresh.socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 20,
      c4,
    );
    const buf = buffersRes.result as {
      console: Array<{ text: string }>;
      network: Array<{ url: string; requestHeaders?: Record<string, string> }>;
    };
    // Child session console log ignored; main frame log truncated to 4096 chars.
    expect(buf.console).toHaveLength(1);
    expect(buf.console[0]!.text.length).toBe(4_096);
    // Network URL redacted + truncated to 2048 chars; headers redacted once on ingest.
    expect(buf.network[0]!.url).toContain("token=[redacted]");
    expect(buf.network[0]!.url).not.toContain("supersecret");
    expect(buf.network[0]!.url.length).toBeLessThanOrEqual(2_048);
    expect(buf.network[0]!.requestHeaders).toEqual({
      Authorization: "[redacted]",
      "X-Custom": "ok",
    });

    // navigate back landing on a blocked domain rejects & unshares immediately.
    fresh.mocks.tabsGoBack.mockImplementationOnce(async () => {
      fresh.tabs[0]!.url = "https://bank.example.com/account";
    });
    const c5 = fresh.socket.sent.length;
    fresh.socket.receive({
      type: "action",
      id: 21,
      tabId: 11,
      action: "navigate",
      params: { action: "back", waitUntil: "none" },
    });
    const navBack = await fresh.socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 21,
      c5,
    );
    expect(navBack.error?.message).toContain("blocked");
    expect(fresh.socket.sent.slice(c5)).toContainEqual({ type: "tabRemoved", tabId: 11 });
    expect(events).toBeDefined();
  });

  it("never deadlocks on JS dialogs: fails fast when open and races click/evaluate against Page.javascriptDialogOpening", async () => {
    const hungClick = createDeferred<unknown>();
    const { socket, events } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/")],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        return [
          {
            frameId: 0,
            result: {
              __amblyOk: true,
              value: {
                found: true,
                ref: "e1",
                x: 100,
                y: 50,
                tag: "button",
                role: "button",
                name: "Delete",
              },
            },
          },
        ];
      },
      onDebuggerSendCommand: async (_target, method, params) => {
        if (
          method === "Input.dispatchMouseEvent" &&
          (params as { type?: string })?.type === "mouseReleased"
        ) {
          // Simulate Chromium stalling mouseReleased while alert() modal is open.
          queueMicrotask(() => {
            events.debuggerOnEvent.emit({ tabId: 10 }, "Page.javascriptDialogOpening", {
              type: "confirm",
              message: "Are you sure?",
            });
          });
          return hungClick.promise;
        }
        return {};
      },
    });

    // Click triggers confirm() -> resolves INSTANTLY with dialogOpened instead of hanging!
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "click",
      params: { ref: "e1" },
    });
    const clickRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(clickRes.error).toBeUndefined();
    expect(clickRes.result).toMatchObject({
      clicked: true,
      x: 100,
      y: 50,
      dialogOpened: { type: "confirm", message: "Are you sure?" },
    });

    // Subsequent action fails fast in <1ms telling the caller to call handle_dialog first.
    const c2 = socket.sent.length;
    socket.receive({ type: "action", id: 2, tabId: 10, action: "snapshot", params: {} });
    const blockedByDialog = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(blockedByDialog.error?.message).toBe(
      'Open confirm dialog: "Are you sure?". Call handle_dialog first.',
    );

    // handleDialog succeeds even while the dialog is open and clears the dialog state.
    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 3,
      tabId: 10,
      action: "handleDialog",
      params: { accept: true },
    });
    const handled = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c3,
    );
    expect(handled.result).toMatchObject({ handled: true, accept: true });
    hungClick.resolve({});
  });

  it("auto-detaches idle debuggers after 45s while respecting watchingTabs", async () => {
    vi.useFakeTimers();
    const { socket, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/"), makeTab(11, "https://watched.example/")],
    });

    // Watched tab 11 must NOT auto-detach while watched.
    socket.receive({ type: "setTabWatching", tabId: 11, watching: true });
    const c1 = socket.sent.length;
    socket.receive({ type: "cdp", id: 1, tabId: 10, method: "Runtime.evaluate" });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 1,
      c1,
    );
    expect(mocks.debuggerAttach).toHaveBeenCalledWith({ tabId: 10 }, "1.3");
    expect(mocks.debuggerAttach).toHaveBeenCalledWith({ tabId: 11 }, "1.3");
    expect(mocks.debuggerDetach).not.toHaveBeenCalled();

    // Advance 45 seconds -> idle tab 10 resets Emulation & detaches; watched tab 11 stays attached.
    await vi.advanceTimersByTimeAsync(45_100);
    expect(mocks.debuggerSendCommand).toHaveBeenCalledWith(
      { tabId: 10 },
      "Emulation.clearDeviceMetricsOverride",
      {},
    );
    expect(mocks.debuggerDetach).toHaveBeenCalledWith({ tabId: 10 });
    expect(mocks.debuggerDetach).not.toHaveBeenCalledWith({ tabId: 11 });
  });

  it("serializes mutating actions on the same tab via withTabLock while running different tabs concurrently", async () => {
    const tab10First = createDeferred<unknown>();
    const tab10Started: string[] = [];
    let tab11CompletedWhileTab10Blocked = false;

    const { socket } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://a.example/"), makeTab(11, "https://b.example/")],
      onDebuggerSendCommand: async (target, method, params) => {
        if (method === "Runtime.evaluate") {
          const expr = (params as { expression?: string })?.expression ?? "";
          if (target.tabId === 10) {
            tab10Started.push(expr);
            if (expr === "first") return tab10First.promise;
            return { result: { type: "string", value: expr } };
          }
          if (target.tabId === 11) {
            tab11CompletedWhileTab10Blocked = true;
            return { result: { type: "string", value: expr } };
          }
        }
        return {};
      },
    });

    const cursor = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "evaluate",
      params: { expression: "first" },
    });
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "evaluate",
      params: { expression: "second" },
    });
    socket.receive({
      type: "action",
      id: 3,
      tabId: 11,
      action: "evaluate",
      params: { expression: "parallel" },
    });

    // Tab 11 completes immediately while tab 10's second evaluate waits behind the first.
    const tab11Res = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      cursor,
    );
    expect(tab11Res.result).toEqual({ result: { type: "string", value: "parallel" } });
    expect(tab11CompletedWhileTab10Blocked).toBe(true);
    expect(tab10Started).toEqual(["first"]);

    tab10First.resolve({ result: { type: "string", value: "first" } });
    const tab10SecondRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      cursor,
    );
    expect(tab10SecondRes.result).toEqual({ result: { type: "string", value: "second" } });
    expect(tab10Started).toEqual(["first", "second"]);
  });

  it("executes compound 1-RTT actions (pressKey via focus, cdpFill slowly with newline & space, click with force, drag) and caches injected pageAgent", async () => {
    const dispatchedActions: Array<{ action: string; params: Record<string, unknown> }> = [];
    const cdpCalls: Array<{ method: string; params: unknown }> = [];

    const { socket, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/")],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        const args = inj["args"] as [string, Record<string, unknown>];
        dispatchedActions.push({ action: args[0], params: args[1] });
        if (args[0] === "resolveRef") {
          return [
            {
              frameId: 0,
              result: {
                __amblyOk: true,
                value: {
                  found: true,
                  ref: "e1",
                  x: 40,
                  y: 60,
                  occludedBy: { tag: "div", role: "dialog", name: "Banner", text: "Cookies" },
                },
              },
            },
          ];
        }
        if (args[0] === "focus") {
          return [
            { frameId: 0, result: { __amblyOk: true, value: { found: true, focused: true } } },
          ];
        }
        if (args[0] === "fill") {
          return [
            {
              frameId: 0,
              result: {
                __amblyOk: true,
                value: { needsCdpInput: true, x: 50, y: 70, clear: true, isContentEditable: true },
              },
            },
          ];
        }
        return [{ frameId: 0, result: { __amblyOk: true, value: { ok: true } } }];
      },
      onDebuggerSendCommand: async (_target, method, params) => {
        cdpCalls.push({ method, params });
        return {};
      },
    });

    // 1) click without force fails on occlusion; passes human-readable _indicatorLabel inline!
    const c1 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "click", params: { ref: "e1" } });
    const occluded = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(occluded.error?.message).toContain("occluded");
    expect(dispatchedActions[0]).toMatchObject({
      action: "resolveRef",
      params: { ref: "e1", _indicatorLabel: "Clicking…" },
    });

    // 2) click with force:true succeeds and dispatches mouse events locally.
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "click",
      params: { ref: "e1", force: true },
    });
    const forced = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(forced.result).toMatchObject({ clicked: true, x: 40, y: 60 });

    // 3) pressKey with ref calls pageAgent "focus" (NOT click!) and dispatches key events.
    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 3,
      tabId: 10,
      action: "pressKey",
      params: { ref: "e1", key: "Enter" },
    });
    const keyRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c3,
    );
    expect(keyRes.result).toEqual({ pressed: "Enter" });
    expect(dispatchedActions.some((d) => d.action === "focus")).toBe(true);

    // 4) cdpFill with slowly:true maps "\n" to Enter and preserves spaces!
    cdpCalls.length = 0;
    const c4 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 4,
      tabId: 10,
      action: "cdpFill",
      params: { ref: "e1", value: "a b\nc", clear: false, slowly: true },
    });
    const fillRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 4,
      c4,
    );
    expect(fillRes.result).toEqual({ filled: true, usedCdp: true });
    const rawKeyDowns = cdpCalls
      .filter(
        (c) =>
          c.method === "Input.dispatchKeyEvent" &&
          (c.params as { type?: string })?.type === "rawKeyDown",
      )
      .map((c) => (c.params as { key?: string })?.key);
    expect(rawKeyDowns).toEqual(["a", " ", "b", "Enter", "c"]);

    // pageAgent.js was only injected ONCE across all 4 actions on tab 10 (injectedTabs cache)!
    const fileInjections = mocks.executeScript.mock.calls.filter(
      (call) => "files" in (call[0] as Record<string, unknown>),
    );
    expect(fileInjections).toHaveLength(1);
  });

  it("handles createTabs (parallel + single group + domcontentloaded), closeTabs, unshareTab, duplicateTab, and waitFor(urlIncludes)", async () => {
    const { socket, events, tabs, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [
        makeTab(10, "https://example.com/", { active: true }),
        makeTab(11, "https://two.example/", { active: false }),
      ],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        // Real domcontentloaded probe returns true.
        return [{ frameId: 0, result: true }];
      },
    });

    // 1) createTabs creates valid tabs in parallel and groups in ONE chrome.tabs.group call.
    const c1 = socket.sent.length;
    socket.receive({
      type: "createTabs",
      requestId: "ct-1",
      urls: ["https://a.example/", "chrome://settings", "https://b.example/"],
      active: false,
      waitUntil: "domcontentloaded",
    });
    const created = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabsCreated" }> =>
        m.type === "tabsCreated" && m.requestId === "ct-1",
      c1,
    );
    expect(created.results).toHaveLength(3);
    expect(created.results[0]?.tab?.url).toBe("https://a.example/");
    expect(created.results[1]?.error).toContain("not allowed");
    expect(created.results[2]?.tab?.url).toBe("https://b.example/");
    expect(mocks.tabsGroup).toHaveBeenCalledTimes(1);
    const createdIds = [created.results[0]!.tabId!, created.results[2]!.tabId!];
    expect(mocks.tabsGroup).toHaveBeenCalledWith({ tabIds: createdIds, groupId: 1 });

    // 2) closeTabs removes multiple tabs in one batch chrome.tabs.remove call.
    const c2 = socket.sent.length;
    socket.receive({ type: "closeTabs", requestId: "cl-1", tabIds: [...createdIds, 9999] });
    const closed = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabsClosed" }> =>
        m.type === "tabsClosed" && m.requestId === "cl-1",
      c2,
    );
    expect(closed.results).toEqual([
      { tabId: createdIds[0], closed: true },
      { tabId: createdIds[1], closed: true },
      { tabId: 9999, closed: false, error: "Tab is not shared." },
    ]);
    expect(mocks.tabsRemove).toHaveBeenCalledWith(createdIds);

    // 3) duplicateTab with active:false preserves previously active tab 10.
    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 30,
      tabId: 11,
      action: "duplicateTab",
      params: { active: false },
    });
    const dupRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 30,
      c3,
    );
    expect(dupRes.error).toBeUndefined();
    expect(mocks.tabsUpdate).toHaveBeenCalledWith(10, { active: true });

    // 4) unshareTab ungroups & replies tabUnshared.
    const c4 = socket.sent.length;
    socket.receive({ type: "unshareTab", requestId: "un-1", tabId: 11 });
    const unshared = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "tabUnshared" }> =>
        m.type === "tabUnshared" && m.requestId === "un-1",
      c4,
    );
    expect(unshared).toEqual({ type: "tabUnshared", requestId: "un-1", unshared: true });
    expect(mocks.tabsUngroup).toHaveBeenCalledWith(11);

    // 5) waitFor({ urlIncludes }) works natively via chrome.tabs.onUpdated without pageAgent injection.
    const scriptsBefore = mocks.executeScript.mock.calls.length;
    const c5 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 31,
      tabId: 10,
      action: "waitFor",
      params: { urlIncludes: "/dashboard", timeoutMs: 2_000 },
    });
    await Promise.resolve();
    tabs[0]!.url = "https://example.com/dashboard";
    events.tabsOnUpdated.emit(10, { url: tabs[0]!.url }, tabs[0]!);
    const waitRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 31,
      c5,
    );
    expect(waitRes.result).toMatchObject({ matched: true });
    expect(mocks.executeScript.mock.calls.length).toBe(scriptsBefore);
  });

  it("uses fast captureVisibleTab (zero debugger attach) for active viewport JPEG screenshots, and Retina-caps CDP screenshots to 1568px", async () => {
    const captureCalls: Array<Record<string, unknown>> = [];
    const { socket, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [
        makeTab(10, "https://example.com/", { active: true }),
        makeTab(11, "https://bg.example/", { active: false }),
      ],
      onDebuggerSendCommand: async (_target, method, params) => {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 },
            cssContentSize: { width: 1440, height: 3136 },
            cssVisualViewport: { pageX: 0, pageY: 0 },
          };
        }
        if (method === "Page.captureScreenshot") {
          captureCalls.push(params as Record<string, unknown>);
          return { data: "Q0RQ" };
        }
        return {};
      },
    });

    // Active tab viewport screenshot -> fast captureVisibleTab with JPEG quality 80 and ZERO debugger attach!
    const c1 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "screenshot", params: {} });
    const fastShot = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(fastShot.result).toMatchObject({ dataBase64: "AAAA", mimeType: "image/jpeg" });
    expect(mocks.captureVisibleTab).toHaveBeenCalledWith(1, { format: "jpeg", quality: 80 });
    expect(mocks.debuggerAttach).not.toHaveBeenCalled();

    // Background tab fullPage screenshot -> CDP with fromSurface:true and clip.scale capping 3136px -> 1568px (scale 0.5).
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 11,
      action: "screenshot",
      params: { fullPage: true },
    });
    const cdpShot = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(cdpShot.result).toEqual({
      dataBase64: "Q0RQ",
      mimeType: "image/jpeg",
      width: 720,
      height: 1568,
      cssWidth: 1440,
      cssHeight: 3136,
      scale: 0.5,
    });
    expect(captureCalls[0]).toMatchObject({
      format: "jpeg",
      quality: 80,
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: 1440, height: 3136, scale: 0.5 },
    });
  });

  it("exposes activeTabAttachable, updateAvailable, shareActiveTab guard, reconnect, and reloadExtension via popup IPC", async () => {
    const { sendRuntimeMessage, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "chrome://settings/", { groupId: -1, active: true })],
      updateAvailableOnProof: true,
    });

    const state = (await sendRuntimeMessage({ type: "ambly:getState" })) as {
      status: string;
      updateAvailable: boolean;
      activeTabAttachable: boolean;
      activeTabBlockReason: "internal" | "blocked" | null;
    };
    expect(state.status).toBe("connected");
    expect(state.updateAvailable).toBe(true);
    expect(state.activeTabAttachable).toBe(false);
    expect(state.activeTabBlockReason).toBe("internal");

    const shareRes = await sendRuntimeMessage({ type: "ambly:shareActiveTab" });
    expect(shareRes).toMatchObject({ ok: false, reason: "unattachable" });

    expect(await sendRuntimeMessage({ type: "ambly:reconnect" })).toEqual({ ok: true });
    expect(await sendRuntimeMessage({ type: "ambly:reloadExtension" })).toEqual({ ok: true });
    expect(mocks.runtimeReload).toHaveBeenCalledTimes(1);
  });

  it("offsets scrolled element & clip screenshots by pageX/pageY and downscales Retina captureVisibleTab images", async () => {
    const captureCalls: Array<Record<string, unknown>> = [];
    const { socket } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/long", { active: true })],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        const args = inj["args"] as [string, Record<string, unknown>] | undefined;
        if (args?.[0] === "resolveRef") {
          return [
            {
              frameId: 0,
              result: {
                __amblyOk: true,
                value: {
                  found: true,
                  ref: "e5",
                  x: 120,
                  y: 90,
                  rect: { x: 20, y: 40, width: 200, height: 100 },
                },
              },
            },
          ];
        }
        // Viewport CSS size probe for captureVisibleTab fast path.
        return [{ frameId: 0, result: { cssWidth: 1440, cssHeight: 900 } }];
      },
      onDebuggerSendCommand: async (_target, method, params) => {
        if (method === "Page.getLayoutMetrics") {
          return {
            cssLayoutViewport: { clientWidth: 1440, clientHeight: 900 },
            cssVisualViewport: { pageX: 15, pageY: 1200 },
            cssContentSize: { width: 1440, height: 4000 },
          };
        }
        if (method === "Page.captureScreenshot") {
          captureCalls.push(params as Record<string, unknown>);
          return { data: "Q0RQ" };
        }
        return {};
      },
    });

    // 1) Element screenshot adds pageX/pageY from cssVisualViewport to viewport-relative rect.
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "screenshot",
      params: { ref: "e5" },
    });
    const elShot = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(captureCalls[0]?.["clip"]).toEqual({
      x: 35,
      y: 1240,
      width: 200,
      height: 100,
      scale: 1,
    });
    expect(elShot.result).toMatchObject({
      width: 200,
      height: 100,
      cssWidth: 200,
      cssHeight: 100,
      scale: 1,
    });

    // 2) Arbitrary clip zoom adds pageX/pageY unless fullPage is true.
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "screenshot",
      params: { clip: { x: 100, y: 50, width: 300, height: 200 } },
    });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(captureCalls[1]?.["clip"]).toEqual({
      x: 115,
      y: 1250,
      width: 300,
      height: 200,
      scale: 1,
    });

    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 3,
      tabId: 10,
      action: "screenshot",
      params: { fullPage: true, clip: { x: 100, y: 50, width: 300, height: 200 } },
    });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c3,
    );
    expect(captureCalls[2]?.["clip"]).toEqual({
      x: 100,
      y: 50,
      width: 300,
      height: 200,
      scale: 1,
    });

    // 3) Retina captureVisibleTab downscales 2880x1800 -> 1568x980 via OffscreenCanvas and reports CSS coords.
    let closedBitmap = false;
    let drawnSize: readonly [number, number] | undefined;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 2880,
        height: 1800,
        close: () => {
          closedBitmap = true;
        },
      })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class FakeOffscreenCanvas {
        readonly width: number;
        readonly height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return {
            drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
              drawnSize = [w, h];
            },
          };
        }
        async convertToBlob() {
          return new Blob([new Uint8Array([1, 2, 3])], { type: "image/jpeg" });
        }
      },
    );

    const c4 = socket.sent.length;
    socket.receive({ type: "action", id: 4, tabId: 10, action: "screenshot", params: {} });
    const retinaShot = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 4,
      c4,
    );
    expect(closedBitmap).toBe(true);
    expect(drawnSize).toEqual([1568, 980]);
    expect(retinaShot.result).toEqual({
      dataBase64: "AQID",
      mimeType: "image/jpeg",
      width: 1568,
      height: 980,
      cssWidth: 1440,
      cssHeight: 900,
      scale: 1.0889,
    });
  });

  it("supports unfocused cdpFill without ref/selector and races hover/drag against JS dialogs", async () => {
    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    const hungHover = createDeferred<unknown>();
    const { socket, events, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/")],
      onDebuggerSendCommand: async (_target, method, params) => {
        cdpCalls.push({ method, params });
        if (
          method === "Input.dispatchMouseEvent" &&
          (params as { type?: string; x?: number })?.type === "mouseMoved" &&
          (params as { x?: number })?.x === 333
        ) {
          queueMicrotask(() => {
            events.debuggerOnEvent.emit({ tabId: 10 }, "Page.javascriptDialogOpening", {
              type: "alert",
              message: "Hovered!",
            });
          });
          return hungHover.promise;
        }
        return {};
      },
    });

    // 1) cdpFill with neither ref nor selector types directly via CDP into the focused element.
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "cdpFill",
      params: { value: "hello world", clear: true, pressEnter: true },
    });
    const fillRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(fillRes.error).toBeUndefined();
    expect(fillRes.result).toEqual({
      filled: true,
      usedCdp: true,
      focusedElement: true,
      pressedEnter: true,
    });
    expect(mocks.executeScript).not.toHaveBeenCalled();
    expect(cdpCalls).toContainEqual({
      method: "Input.insertText",
      params: { text: "hello world" },
    });
    const keyDowns = cdpCalls
      .filter(
        (c) =>
          c.method === "Input.dispatchKeyEvent" &&
          (c.params as { type?: string })?.type === "rawKeyDown",
      )
      .map((c) => (c.params as { key?: string })?.key);
    expect(keyDowns).toEqual(["a", "Backspace", "Enter"]);

    // 2) hover races with Page.javascriptDialogOpening instead of hanging.
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "hover",
      params: { x: 333, y: 120 },
    });
    const hoverRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(hoverRes.result).toMatchObject({
      hovered: true,
      x: 333,
      y: 120,
      dialogOpened: { type: "alert", message: "Hovered!" },
    });
    hungHover.resolve({});

    // Dismiss dialog, then verify drag also races against Page.javascriptDialogOpening.
    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 3,
      tabId: 10,
      action: "handleDialog",
      params: { accept: true },
    });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c3,
    );

    const c4 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 4,
      tabId: 10,
      action: "drag",
      params: { startX: 333, startY: 120, endX: 500, endY: 200, steps: 3 },
    });
    const dragRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 4,
      c4,
    );
    expect(dragRes.result).toMatchObject({
      dragged: true,
      dialogOpened: { type: "alert", message: "Hovered!" },
    });
  });

  it("falls back to CDP mouseWheel when pageAgent scroll reports moved === false", async () => {
    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    let scrollResult: Record<string, unknown> = {
      scrollX: 0,
      scrollY: 300,
      maxScrollX: 0,
      maxScrollY: 1600,
      moved: true,
      x: 640,
      y: 400,
    };
    const { socket, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://canvas.example/")],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        return [{ frameId: 0, result: { __amblyOk: true, value: scrollResult } }];
      },
      onDebuggerSendCommand: async (_target, method, params) => {
        cdpCalls.push({ method, params });
        return {};
      },
    });

    // When JS scroll moves the page, debugger is NOT attached.
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "scroll",
      params: { direction: "down", amount: 300 },
    });
    const jsRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(jsRes.result).toMatchObject({ moved: true, scrollY: 300 });
    expect(mocks.debuggerAttach).not.toHaveBeenCalled();

    // When JS scroll reports moved === false (canvas/Figma/Maps), lazily attach and dispatch CDP mouseWheel!
    scrollResult = {
      scrollX: 0,
      scrollY: 0,
      maxScrollX: 0,
      maxScrollY: 0,
      moved: false,
      x: 320,
      y: 240,
    };
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "scroll",
      params: { direction: "down", amount: 420 },
    });
    const wheelRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(mocks.debuggerAttach).toHaveBeenCalledWith({ tabId: 10 }, "1.3");
    expect(cdpCalls).toContainEqual({
      method: "Input.dispatchMouseEvent",
      params: { type: "mouseWheel", x: 320, y: 240, deltaX: 0, deltaY: 420 },
    });
    expect(wheelRes.result).toMatchObject({
      usedWheel: true,
      x: 320,
      y: 240,
      deltaX: 0,
      deltaY: 420,
    });
  });

  it("rejects tabs dragged out of the Ambly group before reconcile debounce and blocks clicks to blockedDomains links", async () => {
    const cdpCalls: Array<{ method: string; params: unknown }> = [];
    const { socket, tabs, sendRuntimeMessage } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [
        makeTab(10, "https://example.com/", { active: true }),
        makeTab(11, "https://bank.example.com/vault", { groupId: -1, active: false }),
      ],
      localStorage: { blockedDomains: ["bank.example.com"] },
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        return [
          {
            frameId: 0,
            result: {
              __amblyOk: true,
              value: {
                found: true,
                ref: "e1",
                x: 100,
                y: 80,
                linkHref: "https://sub.bank.example.com/transfer",
              },
            },
          },
        ];
      },
      onDebuggerSendCommand: async (_target, method, params) => {
        cdpCalls.push({ method, params });
        return {};
      },
    });

    // 1) Click refuses link to blockedDomains BEFORE dispatching any CDP mouse events.
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "click",
      params: { ref: "e1" },
    });
    const blockedClick = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(blockedClick.error?.message).toBe("Blocked link target domain: sub.bank.example.com");
    expect(cdpCalls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(0);

    // 2) activeTabBlockReason distinguishes "blocked" from "internal".
    tabs[0]!.active = false;
    tabs[1]!.active = true;
    const blockedState = (await sendRuntimeMessage({ type: "ambly:getState" })) as {
      activeTabAttachable: boolean;
      activeTabBlockReason: "internal" | "blocked" | null;
    };
    expect(blockedState.activeTabAttachable).toBe(false);
    expect(blockedState.activeTabBlockReason).toBe("blocked");

    // 3) Dragging tab 10 out of the Ambly group rejects immediately BEFORE the 50ms reconcile debounce.
    tabs[0]!.groupId = -1;
    const c2 = socket.sent.length;
    socket.receive({ type: "cdp", id: 2, tabId: 10, method: "Runtime.evaluate" });
    const unsharedErr = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "cdpResult" }> =>
        m.type === "cdpResult" && m.id === 2,
      c2,
    );
    expect(unsharedErr.error?.message).toBe("Tab is not shared.");
    expect(socket.sent.slice(c2)).toContainEqual({ type: "tabRemoved", tabId: 10 });
  });

  it("handles waitFor({ loadState }) natively and rejects on timeout instead of returning matched:true", async () => {
    const { socket, events, tabs } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/slow", { status: "loading" })],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        // Simulate document still in loading state for domcontentloaded probe.
        return [{ frameId: 0, result: false }];
      },
    });

    // 1) loadState: "load" fails with clear timeout error when tab remains loading.
    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "load", timeoutMs: 40 },
    });
    const loadTimeout = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(loadTimeout.error?.message).toBe('Timed out waiting for loadState "load".');

    // 2) loadState: "domcontentloaded" fails with clear timeout error when document stays loading.
    const c2 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "domcontentloaded", timeoutMs: 40 },
    });
    const dclTimeout = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c2,
    );
    expect(dclTimeout.error?.message).toBe('Timed out waiting for loadState "domcontentloaded".');

    // 3) loadState: "load" resolves when tab transitions to complete.
    const c3 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 3,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "load", timeoutMs: 2_000 },
    });
    await Promise.resolve();
    tabs[0]!.status = "complete";
    events.tabsOnUpdated.emit(10, { status: "complete" }, tabs[0]!);
    const loadOk = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c3,
    );
    expect(loadOk.error).toBeUndefined();
    expect(loadOk.result).toMatchObject({ matched: true, loadState: "load" });

    // 4) loadState: "networkidle" times out when timeoutMs < 500ms quiet window.
    const c4 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 4,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "networkidle", timeoutMs: 50 },
    });
    const netTimeout = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 4,
      c4,
    );
    expect(netTimeout.error?.message).toBe('Timed out waiting for loadState "networkidle".');

    // 5) loadState: "networkidle" waits for active requests to finish + 500ms quiet window.
    vi.useFakeTimers();
    const c5 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 5,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "networkidle", timeoutMs: 5_000 },
    });
    await vi.advanceTimersByTimeAsync(100);
    events.debuggerOnEvent.emit({ tabId: 10 }, "Network.requestWillBeSent", {
      requestId: "req-1",
      request: { url: "https://example.com/api/data", method: "GET" },
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(socket.sent.slice(c5).some((m) => m.type === "actionResult" && m.id === 5)).toBe(false);

    events.debuggerOnEvent.emit({ tabId: 10 }, "Network.loadingFinished", {
      requestId: "req-1",
      encodedDataLength: 128,
    });
    await vi.advanceTimersByTimeAsync(500);
    const netOk = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 5,
      c5,
    );
    expect(netOk.error).toBeUndefined();
    expect(netOk.result).toMatchObject({ matched: true, loadState: "networkidle" });
  });

  it("uses navigation nonce so navigate({ waitUntil: 'domcontentloaded' }) ignores the old document's readyState", async () => {
    let docNonce: string | undefined;
    let committedNewDoc = false;
    const oldDocProbed = createDeferred<void>();

    const { socket, events, tabs, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://old.example/", { status: "complete" })],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        const args = inj["args"] as [string | null] | undefined;
        // First executeScript stamps the old document nonce; subsequent calls are DCL probes.
        if (args && args.length === 1 && typeof args[0] === "string" && docNonce === undefined) {
          docNonce = args[0];
          return [{ frameId: 0, result: undefined }];
        }
        const prevNonce = args?.[0] ?? null;
        if (!committedNewDoc && prevNonce !== null && docNonce === prevNonce) {
          oldDocProbed.resolve();
          return [{ frameId: 0, result: false }];
        }
        return [{ frameId: 0, result: true }];
      },
    });

    mocks.tabsUpdate.mockImplementationOnce(async (_tabId, props) => {
      tabs[0]!.status = "loading";
      if (props.url) tabs[0]!.url = props.url;
      queueMicrotask(() => {
        events.tabsOnUpdated.emit(10, { status: "loading" }, tabs[0]!);
      });
      return { ...tabs[0]! };
    });

    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 1,
      tabId: 10,
      action: "navigate",
      params: { action: "goto", url: "https://new.example/", waitUntil: "domcontentloaded" },
    });

    await oldDocProbed.promise;
    await Promise.resolve();
    expect(socket.sent.slice(c1).some((m) => m.type === "actionResult" && m.id === 1)).toBe(false);
    expect(docNonce).toBeDefined();

    // Commit new document -> next DCL probe sees nonce cleared and resolves immediately.
    committedNewDoc = true;
    events.tabsOnUpdated.emit(10, { url: "https://new.example/" }, tabs[0]!);
    const navRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c1,
    );
    expect(navRes.error).toBeUndefined();
    expect(navRes.result).toMatchObject({ url: "https://new.example/" });
  });

  it("seeds networkidle with already in-flight requests and keeps idle-detach alive across zero-debugger actions", async () => {
    vi.useFakeTimers();
    const { socket, events, mocks } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://example.com/dashboard", { status: "complete" })],
      onExecuteScript: async (inj) => {
        if ("files" in inj) return [{ frameId: 0, result: undefined }];
        return [{ frameId: 0, result: { ok: true, value: { tree: "- main" } } }];
      },
    });

    // Attach debugger first via ensureDebugger, then start a network request BEFORE calling waitFor(networkidle).
    const c0 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "ensureDebugger" });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c0,
    );

    events.debuggerOnEvent.emit({ tabId: 10 }, "Network.requestWillBeSent", {
      requestId: "pre-existing-req",
      request: { url: "https://example.com/api/slow", method: "GET" },
    });

    const c1 = socket.sent.length;
    socket.receive({
      type: "action",
      id: 2,
      tabId: 10,
      action: "waitFor",
      params: { loadState: "networkidle", timeoutMs: 5_000 },
    });

    // Even after 700ms (> 500ms quiet window), waitFor must STILL wait for pre-existing-req!
    await vi.advanceTimersByTimeAsync(700);
    expect(socket.sent.slice(c1).some((m) => m.type === "actionResult" && m.id === 2)).toBe(false);

    events.debuggerOnEvent.emit({ tabId: 10 }, "Network.loadingFinished", {
      requestId: "pre-existing-req",
      encodedDataLength: 64,
    });
    await vi.advanceTimersByTimeAsync(500);
    const idleRes = await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 2,
      c1,
    );
    expect(idleRes.error).toBeUndefined();
    expect(idleRes.result).toMatchObject({ matched: true, loadState: "networkidle" });

    // Zero-debugger snapshot at +30s refreshes the 45s idle-detach timer so debugger stays attached past 45s.
    await vi.advanceTimersByTimeAsync(30_000);
    const c2 = socket.sent.length;
    socket.receive({ type: "action", id: 3, tabId: 10, action: "snapshot", params: {} });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 3,
      c2,
    );

    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.debuggerDetach).not.toHaveBeenCalled();
  });

  it("redacts forwarded external CDP network events and detaches blocked-domain child iframe targets", async () => {
    const cdpCommands: Array<{ method: string; params: unknown }> = [];
    const { socket, events } = await bootBackground({
      groups: [AMBLY_GROUP],
      tabs: [makeTab(10, "https://app.example.com/", { status: "complete" })],
      localStorage: { blockedDomains: ["bank.example.com"] },
      onDebuggerSendCommand: async (_target, method, params) => {
        cdpCommands.push({ method, params });
        return {};
      },
    });

    // Enable external CDP watching on tab 10.
    socket.receive({ type: "setTabWatching", tabId: 10, watching: true });
    const c0 = socket.sent.length;
    socket.receive({ type: "action", id: 1, tabId: 10, action: "ensureDebugger" });
    await socket.waitFor(
      (m): m is Extract<ExtensionToServer, { type: "actionResult" }> =>
        m.type === "actionResult" && m.id === 1,
      c0,
    );

    // 1) Forwarded Network.requestWillBeSent redacts headers + URL tokens.
    const c1 = socket.sent.length;
    events.debuggerOnEvent.emit({ tabId: 10 }, "Network.requestWillBeSent", {
      requestId: "req-sec-1",
      documentURL: "https://app.example.com/?token=docSecret",
      request: {
        url: "https://app.example.com/api?api_key=sk_secret&ok=1",
        headers: {
          Authorization: "Bearer super-secret",
          Cookie: "session=xyz",
          Accept: "application/json",
        },
      },
    });
    const reqEvent = socket.sent
      .slice(c1)
      .find(
        (m): m is Extract<ExtensionToServer, { type: "cdpEvent" }> =>
          m.type === "cdpEvent" && m.method === "Network.requestWillBeSent",
      );
    expect(reqEvent).toBeDefined();
    expect(JSON.stringify(reqEvent?.params)).not.toContain("super-secret");
    expect(JSON.stringify(reqEvent?.params)).not.toContain("session=xyz");
    expect(JSON.stringify(reqEvent?.params)).not.toContain("sk_secret");
    expect(JSON.stringify(reqEvent?.params)).not.toContain("docSecret");
    expect(JSON.stringify(reqEvent?.params)).toContain("application/json");

    // 2) Child Target.attachedToTarget on a blocked domain is suppressed and actively detached.
    const c2 = socket.sent.length;
    events.debuggerOnEvent.emit({ tabId: 10 }, "Target.attachedToTarget", {
      sessionId: "blocked-child-session",
      targetInfo: {
        targetId: "child-1",
        type: "iframe",
        url: "https://login.bank.example.com/oauth",
      },
    });
    events.debuggerOnEvent.emit(
      { tabId: 10, sessionId: "blocked-child-session" },
      "Runtime.consoleAPICalled",
      { args: [{ value: "secret" }] },
    );

    expect(socket.sent.slice(c2).filter((m) => m.type === "cdpEvent")).toHaveLength(0);
    expect(cdpCommands).toContainEqual({
      method: "Target.detachFromTarget",
      params: { sessionId: "blocked-child-session" },
    });
  });
});
