// Only the chrome.* APIs this extension calls; @types/chrome is not a dependency.
declare const __AMBLY_EXT_BUILD_HASH__: string | undefined;

declare namespace chrome {
  export interface ChromeEvent<Listener> {
    addListener(listener: Listener): void;
    removeListener(listener: Listener): void;
  }

  export namespace runtime {
    interface Manifest {
      version: string;
      name: string;
    }
    interface MessageSender {
      tab?: chrome.tabs.Tab;
      frameId?: number;
      id?: string;
      url?: string;
    }
    const id: string;
    function getManifest(): Manifest;
    function getURL(path: string): string;
    function reload(): void;
    function sendMessage<R = unknown>(message: unknown): Promise<R>;
    const onMessage: ChromeEvent<
      (
        message: unknown,
        sender: MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => boolean | void
    >;
    const onInstalled: ChromeEvent<(details: { reason: string; previousVersion?: string }) => void>;
    const onStartup: ChromeEvent<() => void>;
  }

  export namespace storage {
    interface StorageChange {
      oldValue?: unknown;
      newValue?: unknown;
    }
    interface StorageArea {
      get(keys?: string | ReadonlyArray<string> | null): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | ReadonlyArray<string>): Promise<void>;
      clear(): Promise<void>;
    }
    const local: StorageArea;
    const session: StorageArea;
    const onChanged: ChromeEvent<
      (
        changes: Record<string, StorageChange>,
        areaName: "local" | "session" | "sync" | "managed",
      ) => void
    >;
  }

  export namespace alarms {
    interface Alarm {
      name: string;
    }
    function create(
      name: string,
      info: { delayInMinutes?: number; periodInMinutes?: number; when?: number },
    ): Promise<void>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: ChromeEvent<(alarm: Alarm) => void>;
  }

  export namespace tabs {
    interface MutedInfo {
      muted: boolean;
      reason?: string;
      extensionId?: string;
    }
    interface Tab {
      id?: number;
      windowId: number;
      groupId: number;
      index?: number;
      active?: boolean;
      pinned?: boolean;
      audible?: boolean;
      mutedInfo?: MutedInfo;
      status?: string;
      discarded?: boolean;
      openerTabId?: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
    }
    interface TabChangeInfo {
      url?: string;
      title?: string;
      groupId?: number;
      status?: string;
      pinned?: boolean;
      audible?: boolean;
      mutedInfo?: MutedInfo;
      discarded?: boolean;
    }
    function query(info: {
      windowId?: number;
      groupId?: number;
      active?: boolean;
      currentWindow?: boolean;
      lastFocusedWindow?: boolean;
    }): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function create(properties: {
      url?: string;
      active?: boolean;
      windowId?: number;
      index?: number;
      openerTabId?: number;
    }): Promise<Tab>;
    function duplicate(tabId: number): Promise<Tab | undefined>;
    function remove(tabId: number | number[]): Promise<void>;
    function update(
      tabId: number,
      properties: { active?: boolean; url?: string; pinned?: boolean; muted?: boolean },
    ): Promise<Tab | undefined>;
    function reload(tabId: number, reloadProperties?: { bypassCache?: boolean }): Promise<void>;
    function goBack(tabId: number): Promise<void>;
    function goForward(tabId: number): Promise<void>;
    function group(options: {
      tabIds: number | number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    function ungroup(tabIds: number | number[]): Promise<void>;
    function captureVisibleTab(
      windowId?: number,
      options?: { format?: "jpeg" | "png"; quality?: number },
    ): Promise<string>;
    const onCreated: ChromeEvent<(tab: Tab) => void>;
    const onUpdated: ChromeEvent<(tabId: number, changeInfo: TabChangeInfo, tab: Tab) => void>;
    const onRemoved: ChromeEvent<
      (tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void
    >;
    const onReplaced: ChromeEvent<(addedTabId: number, removedTabId: number) => void>;
    const onActivated: ChromeEvent<(activeInfo: { tabId: number; windowId: number }) => void>;
    const onAttached: ChromeEvent<
      (tabId: number, attachInfo: { newWindowId: number; newPosition: number }) => void
    >;
    const onMoved: ChromeEvent<
      (tabId: number, moveInfo: { windowId: number; fromIndex: number; toIndex: number }) => void
    >;
  }

  export namespace tabGroups {
    interface TabGroup {
      id: number;
      windowId: number;
      title?: string;
      color?: string;
      collapsed?: boolean;
    }
    function query(info: { windowId?: number; title?: string }): Promise<TabGroup[]>;
    function update(
      groupId: number,
      properties: {
        title?: string;
        color?:
          | "blue"
          | "grey"
          | "red"
          | "yellow"
          | "green"
          | "pink"
          | "purple"
          | "cyan"
          | "orange";
        collapsed?: boolean;
      },
    ): Promise<TabGroup | undefined>;
    const onCreated: ChromeEvent<(group: TabGroup) => void>;
    const onUpdated: ChromeEvent<(group: TabGroup) => void>;
    const onRemoved: ChromeEvent<(group: TabGroup) => void>;
  }

  export namespace windows {
    interface Window {
      id?: number;
      focused?: boolean;
      type?: string;
      tabs?: chrome.tabs.Tab[];
    }
    function getLastFocused(options?: {
      populate?: boolean;
      windowTypes?: Array<"normal" | "popup" | "panel" | "app" | "devtools">;
    }): Promise<Window>;
    function getAll(options?: {
      populate?: boolean;
      windowTypes?: Array<"normal" | "popup" | "panel" | "app" | "devtools">;
    }): Promise<Window[]>;
    function create(createData?: {
      url?: string | string[];
      focused?: boolean;
      type?: "normal" | "popup" | "panel";
    }): Promise<Window | undefined>;
    function update(windowId: number, properties: { focused?: boolean }): Promise<Window>;
  }

  export namespace scripting {
    interface InjectionTarget {
      tabId: number;
      frameIds?: number[];
      allFrames?: boolean;
    }
    interface InjectionResult<T = unknown> {
      frameId: number;
      documentId?: string;
      result?: T;
    }
    function executeScript<Args extends unknown[] = [], R = unknown>(injection: {
      target: InjectionTarget;
      func: (...args: Args) => R;
      args?: Args;
      world?: "ISOLATED" | "MAIN";
      injectImmediately?: boolean;
    }): Promise<Array<InjectionResult<Awaited<R>>>>;
    function executeScript(injection: {
      target: InjectionTarget;
      files: string[];
      world?: "ISOLATED" | "MAIN";
      injectImmediately?: boolean;
    }): Promise<Array<InjectionResult<unknown>>>;
  }

  export namespace contextMenus {
    interface CreateProperties {
      id?: string;
      title?: string;
      contexts?: ReadonlyArray<string>;
    }
    interface OnClickData {
      menuItemId: string | number;
      pageUrl?: string;
    }
    function create(createProperties: CreateProperties, callback?: () => void): string | number;
    function removeAll(): Promise<void>;
    const onClicked: ChromeEvent<(info: OnClickData, tab?: chrome.tabs.Tab) => void>;
  }

  export namespace commands {
    interface Command {
      name?: string;
      description?: string;
      shortcut?: string;
    }
    function getAll(): Promise<Command[]>;
    const onCommand: ChromeEvent<(command: string, tab?: chrome.tabs.Tab) => void>;
  }

  // `debugger` is a reserved word, so the namespace is declared under another name.
  export namespace _debugger {
    interface Debuggee {
      tabId?: number;
      sessionId?: string;
    }
    function attach(target: Debuggee, requiredVersion: string): Promise<void>;
    function detach(target: Debuggee): Promise<void>;
    interface TargetInfo {
      attached: boolean;
      tabId?: number;
      type?: string;
      url?: string;
    }
    function sendCommand(target: Debuggee, method: string, params?: unknown): Promise<unknown>;
    function getTargets(): Promise<TargetInfo[]>;
    const onEvent: ChromeEvent<(source: Debuggee, method: string, params?: unknown) => void>;
    const onDetach: ChromeEvent<(source: Debuggee, reason: string) => void>;
  }
  export { _debugger as debugger };

  export namespace action {
    function setBadgeText(details: { text: string; tabId?: number }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string; tabId?: number }): Promise<void>;
    function setBadgeTextColor(details: { color: string; tabId?: number }): Promise<void>;
    function setTitle(details: { title: string; tabId?: number }): Promise<void>;
  }
}
