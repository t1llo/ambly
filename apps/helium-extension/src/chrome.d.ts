// Only the chrome.* APIs this extension calls; @types/chrome is not a dependency.
declare namespace chrome {
  export interface ChromeEvent<Listener> {
    addListener(listener: Listener): void;
  }

  export namespace storage {
    interface StorageChange {
      oldValue?: unknown;
      newValue?: unknown;
    }
    interface StorageArea {
      get(keys: string | ReadonlyArray<string>): Promise<Record<string, unknown>>;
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
      info: { delayInMinutes?: number; periodInMinutes?: number },
    ): Promise<void>;
    function clear(name: string): Promise<boolean>;
    const onAlarm: ChromeEvent<(alarm: Alarm) => void>;
  }

  export namespace tabs {
    interface Tab {
      id?: number;
      windowId: number;
      groupId: number;
      url?: string;
      pendingUrl?: string;
      title?: string;
    }
    function query(info: { windowId?: number; groupId?: number }): Promise<Tab[]>;
    function create(properties: { url: string; active?: boolean; windowId?: number }): Promise<Tab>;
    function remove(tabId: number): Promise<void>;
    function update(tabId: number, properties: { active?: boolean }): Promise<Tab | undefined>;
    function group(options: {
      tabIds: number | number[];
      groupId?: number;
      createProperties?: { windowId?: number };
    }): Promise<number>;
    function ungroup(tabIds: number | number[]): Promise<void>;
    const onUpdated: ChromeEvent<
      (
        tabId: number,
        changeInfo: { url?: string; title?: string; groupId?: number },
        tab: Tab,
      ) => void
    >;
    const onRemoved: ChromeEvent<(tabId: number) => void>;
    const onAttached: ChromeEvent<(tabId: number) => void>;
  }

  export namespace tabGroups {
    interface TabGroup {
      id: number;
      windowId: number;
      title?: string;
    }
    function query(info: { windowId?: number }): Promise<TabGroup[]>;
    function update(
      groupId: number,
      properties: { title?: string; color?: "blue" },
    ): Promise<TabGroup | undefined>;
    const onUpdated: ChromeEvent<(group: TabGroup) => void>;
    const onRemoved: ChromeEvent<(group: TabGroup) => void>;
  }

  export namespace windows {
    interface Window {
      id?: number;
    }
    function getLastFocused(options: { windowTypes: Array<"normal"> }): Promise<Window>;
    function update(windowId: number, properties: { focused?: boolean }): Promise<Window>;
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
    }
    function sendCommand(target: Debuggee, method: string, params?: unknown): Promise<unknown>;
    function getTargets(): Promise<TargetInfo[]>;
    const onEvent: ChromeEvent<(source: Debuggee, method: string, params?: unknown) => void>;
    const onDetach: ChromeEvent<(source: Debuggee, reason: string) => void>;
  }
  export { _debugger as debugger };

  export namespace action {
    function setBadgeText(details: { text: string }): Promise<void>;
    function setBadgeBackgroundColor(details: { color: string }): Promise<void>;
  }
}
