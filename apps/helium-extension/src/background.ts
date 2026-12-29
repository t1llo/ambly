import type {
  BrowserExtensionDialog,
  BrowserExtensionTab,
  ExtensionToServer,
  ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import {
  isAllowedNavigationUrl,
  isBlockedCdpEvent,
  isDeniedCdpSessionCommand,
  redactSensitiveHeaders,
  redactSensitiveUrl,
} from "../../../packages/contracts/src/browserExtensionCdp.ts";
import {
  RECONNECT_ALARM,
  createConnection,
  parseJson,
  type ConnectionStatus,
} from "./connection.ts";
import {
  AMBLY_GROUP_TITLE,
  isAttachable,
  isDomainBlocked,
  parseBlockedDomainEntry,
  sharedTabIds,
} from "./tabGroups.ts";

type Send = (message: ExtensionToServer) => void;
type CdpCommand = Extract<ServerToExtension, { type: "cdp" }>;
type ActionCommand = Extract<ServerToExtension, { type: "action" }>;

interface ActivityEntry {
  readonly id: string;
  readonly ts: number;
  readonly tabId?: number;
  readonly action: string;
  readonly detail?: string;
  readonly ok: boolean;
}

interface ConsoleBufferEntry {
  readonly ts: number;
  readonly level: string;
  readonly text: string;
  readonly url?: string;
  readonly lineNumber?: number;
}

interface NetworkBufferEntry {
  readonly requestId: string;
  readonly ts: number;
  readonly url: string;
  readonly method: string;
  readonly resourceType?: string;
  readonly requestHeaders?: Record<string, string>;
  status?: number;
  statusText?: string;
  mimeType?: string;
  responseHeaders?: Record<string, string>;
  encodedDataLength?: number;
  finished?: boolean;
  failed?: boolean;
  errorText?: string;
}

interface OpenDialogState extends BrowserExtensionDialog {
  readonly defaultPrompt?: string;
}

interface KeyDescriptor {
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  readonly text?: string;
  readonly shift?: boolean;
}

interface ResolvedKeySpec {
  readonly key: string;
  readonly code: string;
  readonly windowsVirtualKeyCode: number;
  readonly modifiers: number;
  readonly text?: string;
  readonly commands?: ReadonlyArray<string>;
}

const CDP_VERSION = "1.3";
const RECONCILE_DEBOUNCE_MS = 50;
const ACTIVITY_FLUSH_MS = 500;
const IDLE_DETACH_MS = 45_000;
const MAX_BUFFER_ENTRIES = 200;
const MAX_ACTIVITY_ENTRIES = 12;
const MAX_CONSOLE_TEXT_CHARS = 4_096;
const MAX_NETWORK_URL_CHARS = 2_048;
const MAX_DIALOG_TEXT_CHARS = 2_048;
const MAX_SCREENSHOT_EDGE = 1_568;
const EMPTY_HISTORY_CHECK_MS = 400;
const HASH_NAV_SETTLE_MS = 120;
const DCL_PROBE_RETRY_MS = 60;
const NETWORK_IDLE_QUIET_MS = 500;
const CONTEXT_MENU_ID = "ambly-toggle-share-tab";
const TOGGLE_SHARE_COMMAND = "toggle-share-tab";
const BADGE_COLORS = {
  connected: "#2563eb",
  paused: "#d97706",
  idle: "#9ca3af",
} as const;

const PAGE_AGENT_ACTIONS = new Set([
  "snapshot",
  "find",
  "readText",
  "resolveRef",
  "fill",
  "selectOption",
  "annotate",
  "indicator",
  "focus",
]);

const TAB_LOCKED_ACTIONS = new Set([
  "click",
  "hover",
  "pressKey",
  "drag",
  "cdpFill",
  "fill",
  "selectOption",
  "scroll",
  "screenshot",
  "navigate",
  "evaluate",
]);

const SKIP_ACTIVITY_ACTIONS = new Set([
  "indicator",
  "annotate",
  "ensureDebugger",
  "resolveRef",
  "getBuffers",
  "focus",
]);

const ACTION_INDICATOR_LABELS: Readonly<Record<string, string>> = {
  snapshot: "Taking snapshot…",
  find: "Searching page…",
  readText: "Reading page…",
  fill: "Typing…",
  cdpFill: "Typing…",
  selectOption: "Selecting option…",
  scroll: "Scrolling…",
  waitFor: "Waiting for page…",
  click: "Clicking…",
  hover: "Hovering…",
  pressKey: "Pressing key…",
  drag: "Dragging…",
  navigate: "Navigating…",
  screenshot: "Capturing screenshot…",
  evaluate: "Running script…",
};

const MODIFIER_BITS: Readonly<Record<string, number>> = {
  alt: 1,
  option: 1,
  control: 2,
  ctrl: 2,
  meta: 4,
  cmd: 4,
  command: 4,
  super: 4,
  shift: 8,
};

const NAMED_KEYS: Readonly<Record<string, KeyDescriptor>> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  return: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  del: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  f1: { key: "F1", code: "F1", keyCode: 112 },
  f2: { key: "F2", code: "F2", keyCode: 113 },
  f3: { key: "F3", code: "F3", keyCode: 114 },
  f4: { key: "F4", code: "F4", keyCode: 115 },
  f5: { key: "F5", code: "F5", keyCode: 116 },
  f6: { key: "F6", code: "F6", keyCode: 117 },
  f7: { key: "F7", code: "F7", keyCode: 118 },
  f8: { key: "F8", code: "F8", keyCode: 119 },
  f9: { key: "F9", code: "F9", keyCode: 120 },
  f10: { key: "F10", code: "F10", keyCode: 121 },
  f11: { key: "F11", code: "F11", keyCode: 122 },
  f12: { key: "F12", code: "F12", keyCode: 123 },
};

const PUNCTUATION_KEYS: Readonly<Record<string, KeyDescriptor>> = {
  "-": { key: "-", code: "Minus", keyCode: 189, text: "-" },
  _: { key: "_", code: "Minus", keyCode: 189, text: "_", shift: true },
  "=": { key: "=", code: "Equal", keyCode: 187, text: "=" },
  "+": { key: "+", code: "Equal", keyCode: 187, text: "+", shift: true },
  "[": { key: "[", code: "BracketLeft", keyCode: 219, text: "[" },
  "{": { key: "{", code: "BracketLeft", keyCode: 219, text: "{", shift: true },
  "]": { key: "]", code: "BracketRight", keyCode: 221, text: "]" },
  "}": { key: "}", code: "BracketRight", keyCode: 221, text: "}", shift: true },
  "\\": { key: "\\", code: "Backslash", keyCode: 220, text: "\\" },
  "|": { key: "|", code: "Backslash", keyCode: 220, text: "|", shift: true },
  ";": { key: ";", code: "Semicolon", keyCode: 186, text: ";" },
  ":": { key: ":", code: "Semicolon", keyCode: 186, text: ":", shift: true },
  "'": { key: "'", code: "Quote", keyCode: 222, text: "'" },
  '"': { key: '"', code: "Quote", keyCode: 222, text: '"', shift: true },
  ",": { key: ",", code: "Comma", keyCode: 188, text: "," },
  "<": { key: "<", code: "Comma", keyCode: 188, text: "<", shift: true },
  ".": { key: ".", code: "Period", keyCode: 190, text: "." },
  ">": { key: ">", code: "Period", keyCode: 190, text: ">", shift: true },
  "/": { key: "/", code: "Slash", keyCode: 191, text: "/" },
  "?": { key: "?", code: "Slash", keyCode: 191, text: "?", shift: true },
  "`": { key: "`", code: "Backquote", keyCode: 192, text: "`" },
  "~": { key: "~", code: "Backquote", keyCode: 192, text: "~", shift: true },
  "!": { key: "!", code: "Digit1", keyCode: 49, text: "!", shift: true },
  "@": { key: "@", code: "Digit2", keyCode: 50, text: "@", shift: true },
  "#": { key: "#", code: "Digit3", keyCode: 51, text: "#", shift: true },
  $: { key: "$", code: "Digit4", keyCode: 52, text: "$", shift: true },
  "%": { key: "%", code: "Digit5", keyCode: 53, text: "%", shift: true },
  "^": { key: "^", code: "Digit6", keyCode: 54, text: "^", shift: true },
  "&": { key: "&", code: "Digit7", keyCode: 55, text: "&", shift: true },
  "*": { key: "*", code: "Digit8", keyCode: 56, text: "*", shift: true },
  "(": { key: "(", code: "Digit9", keyCode: 57, text: "(", shift: true },
  ")": { key: ")", code: "Digit0", keyCode: 48, text: ")", shift: true },
};

const DEBUGGER_ATTACH_ERROR =
  "Could not attach debugger to this page (close Chrome DevTools on this tab if it is open, then retry).";

let send: Send | undefined;
let status: ConnectionStatus = "connecting";
let paused = false;
let updateAvailable = false;
let blockedDomains: string[] = [];
let activityLog: ActivityEntry[] = [];
let published = "";
let bootstrapped = false;
let suppressSelfReconcile = 0;

/** Shared tabs in Ambly groups, mirrored to the server without eagerly attaching chrome.debugger. */
const shared = new Map<number, BrowserExtensionTab>();
/** Cached tab group ids titled "Ambly" so unrelated tab updates short-circuit in O(1). */
const amblyGroupIds = new Set<number>();
/** Tabs where debugger attach failed on a specific URL; cleared on navigation/load/undiscard. */
const failedAt = new Map<number, string>();
/** Tabs with an active chrome.debugger session and observation domains enabled. */
const attachedDebuggers = new Set<number>();
/** Per-tab mutex deduplicating concurrent lazy chrome.debugger.attach calls. */
const attaching = new Map<number, Promise<{ readonly ok: boolean; readonly error?: string }>>();
/** Set strictly around extension-initiated chrome.debugger.detach awaits. */
const internalDetaching = new Set<number>();
/** Tabs whose releaseTab detach is in flight; subsequent CDP commands wait for it. */
const releasing = new Map<number, Promise<void>>();
/** Tabs being watched by external CDP clients; only these forward raw cdpEvent frames. */
const watchingTabs = new Set<number>();
/** Child CDP sessions attached to blocked-domain targets, suppressed while detach completes. */
const blockedChildSessions = new Map<number, Set<string>>();
/** Tabs where pageAgent.js is currently loaded, skipping probe IPC on cold tabs. */
const injectedTabs = new Set<number>();
/** Per-tab execution queue serializing mutating/gesture/screenshot actions on the same tab. */
const tabLocks = new Map<number, Promise<unknown>>();

const consoleBuffers = new Map<number, ConsoleBufferEntry[]>();
const networkBuffers = new Map<number, NetworkBufferEntry[]>();
const networkInFlight = new Map<number, Map<string, NetworkBufferEntry>>();
const networkActivityWaiters = new Map<
  number,
  Set<(event: { readonly kind: "started" | "ended"; readonly requestId: string }) => void>
>();
const openDialogs = new Map<number, OpenDialogState>();
const dialogOpenedWaiters = new Map<number, Set<(dialog: OpenDialogState) => void>>();
const lastDebuggerActivity = new Map<number, number>();
const idleDetachTimers = new Map<number, ReturnType<typeof setTimeout>>();

let queue = Promise.resolve();
/** Tab membership changes run one at a time so announcements and detaches never interleave. */
const serial = (task: () => Promise<void>) => {
  queue = queue.then(task).catch((error: unknown) => console.warn("Ambly:", error));
};

const runSerial = <T>(task: () => Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    serial(async () => {
      try {
        resolve(await task());
      } catch (error) {
        reject(error);
      }
    });
  });

const withTabLock = async <T>(tabId: number, task: () => Promise<T>): Promise<T> => {
  const previous = tabLocks.get(tabId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  tabLocks.set(tabId, tail);
  await previous;
  try {
    return await task();
  } finally {
    release();
    if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId);
  }
};

const delayMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const truncateText = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

const originOf = (url: string): string | undefined => {
  if (!URL.canParse(url)) return undefined;
  const origin = new URL(url).origin;
  return origin === "null" ? undefined : origin;
};

const isMacPlatform = (): boolean => {
  const nav = globalThis.navigator as { platform?: string; userAgent?: string } | undefined;
  const hint = `${nav?.platform ?? ""} ${nav?.userAgent ?? ""}`.toLowerCase();
  return hint.includes("mac");
};

const normalizeDomainList = (domains: unknown): string[] => {
  if (!Array.isArray(domains)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const entry of domains) {
    if (typeof entry !== "string") continue;
    const parsed = parseBlockedDomainEntry(entry);
    if (parsed === null || seen.has(parsed)) continue;
    seen.add(parsed);
    normalized.push(parsed);
  }
  return normalized;
};

const isTabUrlBlocked = (tab: { readonly url?: string; readonly pendingUrl?: string }): boolean =>
  (typeof tab.url === "string" && tab.url.length > 0 && isDomainBlocked(tab.url, blockedDomains)) ||
  (typeof tab.pendingUrl === "string" &&
    tab.pendingUrl.length > 0 &&
    isDomainBlocked(tab.pendingUrl, blockedDomains));

const pushRing = <T>(map: Map<number, T[]>, tabId: number, item: T) => {
  let list = map.get(tabId);
  if (!list) {
    list = [];
    map.set(tabId, list);
  }
  list.push(item);
  if (list.length > MAX_BUFFER_ENTRIES) {
    list.splice(0, list.length - MAX_BUFFER_ENTRIES);
  }
};

let activityFlushTimer: ReturnType<typeof setTimeout> | undefined;
const scheduleActivityFlush = () => {
  if (activityFlushTimer !== undefined) return;
  activityFlushTimer = setTimeout(() => {
    activityFlushTimer = undefined;
    void chrome.storage.session.set({ activityLog }).catch(() => undefined);
  }, ACTIVITY_FLUSH_MS);
};

const recordActivity = (action: string, ok: boolean, tabId?: number, detail?: string) => {
  if (SKIP_ACTIVITY_ACTIONS.has(action)) return;
  const entry: ActivityEntry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ts: Date.now(),
    ...(tabId === undefined ? {} : { tabId }),
    action,
    ...(detail === undefined ? {} : { detail }),
    ok,
  };
  activityLog = [entry, ...activityLog].slice(0, MAX_ACTIVITY_ENTRIES);
  scheduleActivityFlush();
};

const publish = () => {
  const next = JSON.stringify({ state: status, tabCount: shared.size, paused, updateAvailable });
  if (next === published) return;
  published = next;
  void chrome.storage.session
    .set({ status: { state: status, tabCount: shared.size, paused }, updateAvailable })
    .catch(() => undefined);

  if (paused) {
    void chrome.action.setBadgeText({ text: "||" }).catch(() => undefined);
    void chrome.action
      .setBadgeBackgroundColor({ color: BADGE_COLORS.paused })
      .catch(() => undefined);
    void chrome.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => undefined);
    void chrome.action.setTitle({ title: "Ambly: Paused" }).catch(() => undefined);
    return;
  }

  if (status === "connected") {
    void chrome.action
      .setBadgeText({ text: shared.size > 0 ? String(shared.size) : "•" })
      .catch(() => undefined);
    void chrome.action
      .setBadgeBackgroundColor({ color: BADGE_COLORS.connected })
      .catch(() => undefined);
    void chrome.action.setBadgeTextColor({ color: "#ffffff" }).catch(() => undefined);
    void chrome.action
      .setTitle({
        title: `Ambly: Connected (${shared.size} ${shared.size === 1 ? "tab" : "tabs"} shared)`,
      })
      .catch(() => undefined);
    return;
  }

  void chrome.action.setBadgeText({ text: "" }).catch(() => undefined);
  void chrome.action.setBadgeBackgroundColor({ color: BADGE_COLORS.idle }).catch(() => undefined);
  void chrome.action.setTitle({ title: `Ambly: ${status}` }).catch(() => undefined);
};

const tabInfo = (tabId: number, tab: chrome.tabs.Tab, fallbackUrl = ""): BrowserExtensionTab => {
  const dialog = openDialogs.get(tabId);
  return {
    tabId,
    url: tab.url || tab.pendingUrl || fallbackUrl,
    title: tab.title ?? "",
    active: tab.active ?? false,
    loading: tab.status === "loading",
    windowId: tab.windowId,
    index: tab.index ?? 0,
    pinned: tab.pinned ?? false,
    audible: tab.audible ?? false,
    muted: tab.mutedInfo?.muted ?? false,
    groupId: tab.groupId,
    ...(tab.openerTabId === undefined ? {} : { openerTabId: tab.openerTabId }),
    ...(dialog === undefined ? {} : { dialog: { type: dialog.type, message: dialog.message } }),
  };
};

const sameTab = (a: BrowserExtensionTab, b: BrowserExtensionTab): boolean =>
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
  a.dialog?.type === b.dialog?.type &&
  a.dialog?.message === b.dialog?.message;

const clearIdleDetachTimer = (tabId: number) => {
  const timer = idleDetachTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    idleDetachTimers.delete(tabId);
  }
};

const cleanupTabState = (tabId: number) => {
  failedAt.delete(tabId);
  attachedDebuggers.delete(tabId);
  watchingTabs.delete(tabId);
  blockedChildSessions.delete(tabId);
  injectedTabs.delete(tabId);
  consoleBuffers.delete(tabId);
  networkBuffers.delete(tabId);
  networkInFlight.delete(tabId);
  networkActivityWaiters.delete(tabId);
  openDialogs.delete(tabId);
  dialogOpenedWaiters.delete(tabId);
  lastDebuggerActivity.delete(tabId);
  clearIdleDetachTimer(tabId);
};

const unshare = (tabId: number) => {
  if (shared.delete(tabId) && !paused) {
    send?.({ type: "tabRemoved", tabId });
  }
};

const safeDetach = async (tabId: number) => {
  attachedDebuggers.delete(tabId);
  blockedChildSessions.delete(tabId);
  clearIdleDetachTimer(tabId);
  lastDebuggerActivity.delete(tabId);
  internalDetaching.add(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // Already detached or tab closed.
  } finally {
    internalDetaching.delete(tabId);
  }
};

const maybeIdleDetach = async (tabId: number) => {
  if (!attachedDebuggers.has(tabId)) return;
  if (watchingTabs.has(tabId) || openDialogs.has(tabId)) {
    touchDebuggerActivity(tabId);
    return;
  }
  const last = lastDebuggerActivity.get(tabId) ?? 0;
  const elapsed = Date.now() - last;
  if (elapsed < IDLE_DETACH_MS - 50) {
    clearIdleDetachTimer(tabId);
    idleDetachTimers.set(
      tabId,
      setTimeout(() => {
        idleDetachTimers.delete(tabId);
        void maybeIdleDetach(tabId);
      }, IDLE_DETACH_MS - elapsed),
    );
    return;
  }
  await Promise.allSettled([
    chrome.debugger.sendCommand({ tabId }, "Emulation.clearDeviceMetricsOverride", {}),
    chrome.debugger.sendCommand({ tabId }, "Emulation.setEmulatedMedia", { features: [] }),
  ]);
  await safeDetach(tabId);
};

const touchDebuggerActivity = (tabId: number) => {
  lastDebuggerActivity.set(tabId, Date.now());
  clearIdleDetachTimer(tabId);
  if (!attachedDebuggers.has(tabId)) return;
  idleDetachTimers.set(
    tabId,
    setTimeout(() => {
      idleDetachTimers.delete(tabId);
      void maybeIdleDetach(tabId);
    }, IDLE_DETACH_MS),
  );
};

const rawAttach = async (tabId: number): Promise<boolean> => {
  try {
    await chrome.debugger.attach({ tabId }, CDP_VERSION);
    return true;
  } catch {
    // A session can outlive a prior worker lifecycle; drop once and retry.
    await safeDetach(tabId);
    try {
      await chrome.debugger.attach({ tabId }, CDP_VERSION);
      return true;
    } catch {
      return false;
    }
  }
};

const ensureDebugger = async (
  tabId: number,
): Promise<{ readonly ok: boolean; readonly error?: string }> => {
  await releasing.get(tabId);
  const known = shared.get(tabId);
  if (!known || paused) return { ok: false, error: "Tab is not shared." };
  if (isDomainBlocked(known.url, blockedDomains)) {
    return { ok: false, error: "Domain is blocked by Ambly extension settings." };
  }
  if (attachedDebuggers.has(tabId)) {
    touchDebuggerActivity(tabId);
    return { ok: true };
  }
  if (failedAt.get(tabId) === known.url) {
    return { ok: false, error: DEBUGGER_ATTACH_ERROR };
  }
  const inFlight = attaching.get(tabId);
  if (inFlight) return inFlight;

  const task = (async () => {
    try {
      if (!(await rawAttach(tabId))) {
        const latest = shared.get(tabId);
        if (latest) failedAt.set(tabId, latest.url);
        return { ok: false, error: DEBUGGER_ATTACH_ERROR };
      }
      if (!shared.has(tabId) || paused) {
        await safeDetach(tabId);
        return { ok: false, error: "Tab is not shared." };
      }
      await Promise.allSettled([
        chrome.debugger.sendCommand({ tabId }, "Page.enable"),
        chrome.debugger.sendCommand({ tabId }, "Runtime.enable"),
        chrome.debugger.sendCommand({ tabId }, "Network.enable", {
          maxTotalBufferSize: 0,
          maxResourceBufferSize: 0,
        }),
      ]);
      if (!shared.has(tabId) || paused) {
        await safeDetach(tabId);
        return { ok: false, error: "Tab is not shared." };
      }
      attachedDebuggers.add(tabId);
      failedAt.delete(tabId);
      touchDebuggerActivity(tabId);
      return { ok: true };
    } finally {
      attaching.delete(tabId);
    }
  })();

  attaching.set(tabId, task);
  return task;
};

const verifyLiveSharedTab = async (
  tabId: number,
): Promise<
  | { readonly ok: true; readonly tab: BrowserExtensionTab; readonly liveTab: chrome.tabs.Tab }
  | { readonly ok: false; readonly message: string }
> => {
  const known = shared.get(tabId);
  if (!known) return { ok: false, message: "Tab is not shared." };
  if (isDomainBlocked(known.url, blockedDomains)) {
    unshare(tabId);
    cleanupTabState(tabId);
    void safeDetach(tabId);
    publish();
    return { ok: false, message: "Domain is blocked by Ambly extension settings." };
  }

  let liveTab: chrome.tabs.Tab;
  try {
    liveTab = await chrome.tabs.get(tabId);
  } catch {
    unshare(tabId);
    cleanupTabState(tabId);
    void safeDetach(tabId);
    publish();
    return { ok: false, message: "Tab is not shared." };
  }

  let inAmblyGroup = false;
  if (liveTab.groupId !== -1) {
    if (amblyGroupIds.has(liveTab.groupId)) {
      inAmblyGroup = true;
    } else if (amblyGroupIds.size === 0) {
      const groups = await chrome.tabGroups.query({ windowId: liveTab.windowId }).catch(() => []);
      for (const group of groups) {
        if (group.title === AMBLY_GROUP_TITLE) amblyGroupIds.add(group.id);
      }
      inAmblyGroup = amblyGroupIds.has(liveTab.groupId);
    }
  }
  if (!inAmblyGroup) {
    unshare(tabId);
    cleanupTabState(tabId);
    void safeDetach(tabId);
    publish();
    return { ok: false, message: "Tab is not shared." };
  }

  if (liveTab.discarded === true) {
    return { ok: false, message: "Tab is discarded. Focus or reload the tab first." };
  }
  if (isTabUrlBlocked(liveTab)) {
    unshare(tabId);
    cleanupTabState(tabId);
    void safeDetach(tabId);
    publish();
    return { ok: false, message: "Domain is blocked by Ambly extension settings." };
  }
  const effectiveUrl = liveTab.url || liveTab.pendingUrl || "";
  if (!isAttachable(effectiveUrl)) {
    unshare(tabId);
    cleanupTabState(tabId);
    void safeDetach(tabId);
    publish();
    return { ok: false, message: "Tab URL is not attachable." };
  }

  return { ok: true, tab: known, liveTab };
};

const ensureTabsInAmblyGroup = async (tabIds: number[], windowId: number): Promise<number> => {
  const groups = await chrome.tabGroups.query({ windowId });
  const existing = groups.find((candidate) => candidate.title === AMBLY_GROUP_TITLE);
  let groupId: number;
  const arg = tabIds.length === 1 ? tabIds[0]! : tabIds;
  if (existing) {
    groupId = await chrome.tabs.group({ tabIds: arg, groupId: existing.id });
  } else {
    groupId = await chrome.tabs.group({ tabIds: arg, createProperties: { windowId } });
    await chrome.tabGroups.update(groupId, { title: AMBLY_GROUP_TITLE, color: "blue" });
  }
  amblyGroupIds.add(groupId);
  return groupId;
};

const ensureTabInAmblyGroup = (tabId: number, windowId: number): Promise<number> =>
  ensureTabsInAmblyGroup([tabId], windowId);

const reconcile = async (announce: boolean) => {
  await loadPersistedState();
  const link = send;
  if (!link) return;
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
  if (send !== link) return;

  amblyGroupIds.clear();
  for (const group of groups) {
    if (group.title === AMBLY_GROUP_TITLE) amblyGroupIds.add(group.id);
  }

  const wanted = sharedTabIds(tabs, groups);
  for (const tabId of Array.from(failedAt.keys())) {
    if (!wanted.has(tabId)) failedAt.delete(tabId);
  }

  for (const tabId of Array.from(shared.keys())) {
    if (wanted.has(tabId)) continue;
    unshare(tabId);
    cleanupTabState(tabId);
    await safeDetach(tabId);
  }

  for (const tab of tabs) {
    if (tab.id === undefined || !wanted.has(tab.id)) continue;
    const effectiveUrl = tab.url && tab.url.length > 0 ? tab.url : (tab.pendingUrl ?? "");
    const known = shared.get(tab.id);
    if (!isAttachable(effectiveUrl) || isTabUrlBlocked(tab)) {
      if (known) {
        unshare(tab.id);
        cleanupTabState(tab.id);
        await safeDetach(tab.id);
      }
      continue;
    }
    const next = tabInfo(tab.id, tab);
    if (known) {
      if (!sameTab(known, next)) {
        shared.set(tab.id, next);
        if (announce && !paused) link({ type: "tabUpdated", tab: next });
      }
      continue;
    }
    shared.set(tab.id, next);
    if (announce && !paused) link({ type: "tabAdded", tab: next });
  }
  publish();
};

let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
const clearScheduledReconcile = () => {
  if (reconcileTimer !== undefined) {
    clearTimeout(reconcileTimer);
    reconcileTimer = undefined;
  }
};

const scheduleReconcile = () => {
  if (!send || suppressSelfReconcile > 0) return;
  clearScheduledReconcile();
  reconcileTimer = setTimeout(() => {
    reconcileTimer = undefined;
    if (!send) return;
    serial(() => reconcile(true));
  }, RECONCILE_DEBOUNCE_MS);
};

const enforceBlockedDomainsOnShared = () => {
  let removedAny = false;
  for (const [tabId, tab] of Array.from(shared.entries())) {
    if (isDomainBlocked(tab.url, blockedDomains)) {
      unshare(tabId);
      cleanupTabState(tabId);
      void safeDetach(tabId);
      removedAny = true;
    }
  }
  if (removedAny) publish();
  scheduleReconcile();
};

const invokePageAgent = async (
  tabId: number,
  action: string,
  params: Record<string, unknown> = {},
  indicatorLabel?: string,
  skipInjectIfMissing = false,
): Promise<unknown> => {
  const effectiveParams =
    indicatorLabel !== undefined && !paused
      ? { ...params, _indicatorLabel: indicatorLabel }
      : params;

  const run = () =>
    chrome.scripting.executeScript({
      target: { tabId },
      func: (act: string, prm: Record<string, unknown>) => {
        const agent = (
          window as unknown as {
            __amblyPageAgent?: {
              dispatch: (a: string, p: Record<string, unknown>) => unknown;
            };
          }
        ).__amblyPageAgent;
        if (!agent || typeof agent.dispatch !== "function") {
          return { __amblyNeedsInject: true as const };
        }
        return Promise.resolve(agent.dispatch(act, prm)).then(
          (value) => ({ __amblyOk: true as const, value }),
          (error: unknown) => ({
            __amblyOk: false as const,
            error: error instanceof Error ? error.message : String(error),
          }),
        );
      },
      args: [action, effectiveParams],
    });

  type PageAgentPayload =
    | { __amblyNeedsInject: true }
    | { __amblyOk: true; value: unknown }
    | { __amblyOk: false; error: string };

  if (!injectedTabs.has(tabId)) {
    if (skipInjectIfMissing) return undefined;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["pageAgent.js"],
    });
    injectedTabs.add(tabId);
  }

  let results = await run();
  let payload: PageAgentPayload | undefined = results[0]?.result;

  if (payload && "__amblyNeedsInject" in payload) {
    injectedTabs.delete(tabId);
    if (skipInjectIfMissing) return undefined;
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["pageAgent.js"],
    });
    injectedTabs.add(tabId);
    results = await run();
    payload = results[0]?.result;
  }

  if (!payload || "__amblyNeedsInject" in payload) {
    injectedTabs.delete(tabId);
    throw new Error("Failed to initialize Ambly page agent on this tab.");
  }
  if (!payload.__amblyOk) {
    throw new Error(payload.error || `Page agent action '${action}' failed.`);
  }
  return payload.value;
};

const setPaused = async (next: boolean) => {
  if (paused === next) return;
  paused = next;
  await chrome.storage.local.set({ paused }).catch(() => undefined);

  if (paused) {
    const link = send;
    link?.({ type: "state", paused: true });
    link?.({ type: "tabs", tabs: [], paused: true });

    const toDetach = Array.from(attachedDebuggers);
    const tabsToHideIndicator = Array.from(injectedTabs);
    watchingTabs.clear();
    consoleBuffers.clear();
    networkBuffers.clear();
    networkInFlight.clear();
    networkActivityWaiters.clear();
    openDialogs.clear();
    dialogOpenedWaiters.clear();
    for (const timer of idleDetachTimers.values()) clearTimeout(timer);
    idleDetachTimers.clear();
    lastDebuggerActivity.clear();

    for (const tabId of tabsToHideIndicator) {
      void invokePageAgent(tabId, "indicator", { active: false }, undefined, true).catch(
        () => undefined,
      );
    }
    await Promise.all(toDetach.map(safeDetach));
    publish();
    return;
  }

  send?.({ type: "state", paused: false });
  await runSerial(async () => {
    await reconcile(false);
    if (!paused && send) {
      send({ type: "tabs", tabs: Array.from(shared.values()), paused: false });
    }
  });
  publish();
};

const cdpError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  // chrome.debugger reports protocol errors as the JSON of the CDP error object.
  const parsed = parseJson(message);
  if (typeof parsed === "object" && parsed !== null) {
    const code: unknown = Reflect.get(parsed, "code");
    const text: unknown = Reflect.get(parsed, "message");
    if (typeof code === "number" && typeof text === "string") return { code, message: text };
  }
  return { code: -32000, message };
};

const formatOpenDialogError = (dialog: OpenDialogState): string =>
  `Open ${dialog.type} dialog: "${dialog.message}". Call handle_dialog first.`;

const raceWithDialog = async <T>(
  tabId: number,
  work: () => Promise<T>,
): Promise<
  | { readonly kind: "result"; readonly value: T }
  | { readonly kind: "dialog"; readonly dialog: OpenDialogState }
> => {
  const existing = openDialogs.get(tabId);
  if (existing) return { kind: "dialog", dialog: existing };

  let resolveDialog!: (dialog: OpenDialogState) => void;
  const dialogPromise = new Promise<{
    readonly kind: "dialog";
    readonly dialog: OpenDialogState;
  }>((resolve) => {
    resolveDialog = (dialog) => resolve({ kind: "dialog", dialog });
  });

  let waiters = dialogOpenedWaiters.get(tabId);
  if (!waiters) {
    waiters = new Set();
    dialogOpenedWaiters.set(tabId, waiters);
  }
  waiters.add(resolveDialog);

  const workPromise = work().then((value) => ({ kind: "result" as const, value }));
  // Prevent unhandled rejection if the underlying CDP command fails after a dialog wins the race.
  workPromise.catch(() => undefined);

  try {
    return await Promise.race([workPromise, dialogPromise]);
  } finally {
    const current = dialogOpenedWaiters.get(tabId);
    current?.delete(resolveDialog);
    if (current && current.size === 0) dialogOpenedWaiters.delete(tabId);
  }
};

const runCdp = async ({ id, tabId, sessionId, method, params }: CdpCommand) => {
  const link = send;
  if (paused) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32000, message: "Ambly browser automation is paused." },
    });
  }
  if (method !== "Page.handleJavaScriptDialog") {
    const openDialog = openDialogs.get(tabId);
    if (openDialog) {
      return link?.({
        type: "cdpResult",
        id,
        error: { code: -32000, message: formatOpenDialogError(openDialog) },
      });
    }
  }
  await releasing.get(tabId);
  const verified = await verifyLiveSharedTab(tabId);
  if (!verified.ok) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32000, message: verified.message },
    });
  }
  if (
    method === "Page.navigate" &&
    isRecord(params) &&
    typeof params["url"] === "string" &&
    isDomainBlocked(params["url"], blockedDomains)
  ) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32000, message: "Target domain is blocked by Ambly extension settings." },
    });
  }
  // The server refuses these too; checking here keeps the group the limit if the secret leaks.
  const effectiveUrl = verified.liveTab.url || verified.tab.url;
  if (isDeniedCdpSessionCommand(method, params, originOf(effectiveUrl))) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32601, message: "Not allowed through the Ambly extension" },
    });
  }
  const attached = await ensureDebugger(tabId);
  if (!attached.ok) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32000, message: attached.error ?? DEBUGGER_ATTACH_ERROR },
    });
  }
  try {
    const target = sessionId === undefined ? { tabId } : { tabId, sessionId };
    const result = await chrome.debugger.sendCommand(target, method, params);
    touchDebuggerActivity(tabId);
    link?.({ type: "cdpResult", id, result: result ?? {} });
  } catch (error) {
    link?.({ type: "cdpResult", id, error: cdpError(error) });
  }
};

const findTargetWindowId = async (): Promise<number | undefined> => {
  const allGroups = await chrome.tabGroups.query({});
  const amblyGroup = allGroups.find((candidate) => candidate.title === AMBLY_GROUP_TITLE);
  if (amblyGroup) return amblyGroup.windowId;

  try {
    const focused = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    if (focused.id !== undefined) return focused.id;
  } catch {
    // Fall through to window creation.
  }
  return undefined;
};

const createTabInBestWindow = async (url: string, active: boolean): Promise<chrome.tabs.Tab> => {
  const windowId = await findTargetWindowId();
  if (windowId !== undefined) {
    return chrome.tabs.create({ url, active, windowId });
  }

  // On macOS Helium can be running with zero open normal windows; create one cleanly.
  const createdWindow = await chrome.windows.create({ url, focused: active, type: "normal" });
  const tab = createdWindow?.tabs?.[0];
  if (tab) return tab;
  if (createdWindow?.id !== undefined) {
    const queried = await chrome.tabs.query({ windowId: createdWindow.id });
    if (queried[0]) return queried[0];
  }
  throw new Error("The browser did not create a tab.");
};

const stampNavigationNonce = async (tabId: number): Promise<string | undefined> => {
  const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: (value: string) => {
        (globalThis as unknown as { __amblyNavNonce?: string }).__amblyNavNonce = value;
      },
      args: [nonce],
    });
    return nonce;
  } catch {
    // Current page may be unscriptable before navigating to a real document.
    return undefined;
  }
};

const probeDomContentLoaded = async (
  tabId: number,
  prevNonce: string | undefined,
): Promise<boolean> => {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      injectImmediately: true,
      func: (previous: string | null) => {
        const currentNonce = (globalThis as unknown as { __amblyNavNonce?: string })
          .__amblyNavNonce;
        if (previous !== null && currentNonce === previous) return false;
        if (document.readyState !== "loading") return true;
        return new Promise<boolean>((res) => {
          document.addEventListener("DOMContentLoaded", () => res(true), { once: true });
        });
      },
      args: [prevNonce ?? null],
    });
    return results[0]?.result === true;
  } catch {
    return false;
  }
};

const waitForTabReady = async (
  tabId: number,
  waitUntil: "none" | "domcontentloaded" | "load",
  timeoutMs: number,
  options: {
    readonly trigger?: () => Promise<void>;
    readonly checkEmptyHistory?: boolean;
    readonly initialUrl?: string;
    readonly prevNonce?: string;
  } = {},
): Promise<void> => {
  if (waitUntil === "none") {
    if (options.trigger) await options.trigger();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let sawNavigationActivity = false;
    let dclChecking = false;
    let probeRetryTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(timer);
      if (emptyHistoryTimer !== undefined) clearTimeout(emptyHistoryTimer);
      if (probeRetryTimer !== undefined) clearTimeout(probeRetryTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const tryProbeDomContentLoaded = () => {
      if (settled || waitUntil !== "domcontentloaded" || dclChecking) return;
      if (probeRetryTimer !== undefined) {
        clearTimeout(probeRetryTimer);
        probeRetryTimer = undefined;
      }
      dclChecking = true;
      void probeDomContentLoaded(tabId, options.prevNonce).then((ready) => {
        dclChecking = false;
        if (settled) return;
        if (ready) {
          done();
          return;
        }
        probeRetryTimer = setTimeout(() => {
          probeRetryTimer = undefined;
          tryProbeDomContentLoaded();
        }, DCL_PROBE_RETRY_MS);
      });
    };

    const onUpdated = (
      updatedTabId: number,
      change: chrome.tabs.TabChangeInfo,
      updatedTab: chrome.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId) return;
      if (change.status === "loading" || change.url !== undefined) {
        sawNavigationActivity = true;
        if (emptyHistoryTimer !== undefined) {
          clearTimeout(emptyHistoryTimer);
          emptyHistoryTimer = undefined;
        }
      }
      if (change.status === "complete") {
        done();
        return;
      }
      if (
        waitUntil === "domcontentloaded" &&
        (change.url !== undefined || change.status === "loading")
      ) {
        if (updatedTab.status === "complete" && options.prevNonce === undefined) {
          done();
        } else {
          tryProbeDomContentLoaded();
        }
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) done(new Error("Tab was closed during navigation."));
    };

    const timer = setTimeout(() => {
      done(new Error(`Navigation timed out after ${timeoutMs}ms waiting for ${waitUntil}.`));
    }, timeoutMs);

    let emptyHistoryTimer: ReturnType<typeof setTimeout> | undefined;
    if (options.checkEmptyHistory) {
      emptyHistoryTimer = setTimeout(
        () => {
          emptyHistoryTimer = undefined;
          if (settled || sawNavigationActivity) return;
          void chrome.tabs
            .get(tabId)
            .then((current) => {
              if (
                !settled &&
                !sawNavigationActivity &&
                current.status !== "loading" &&
                (options.initialUrl === undefined || current.url === options.initialUrl)
              ) {
                done();
              }
            })
            .catch(() => undefined);
        },
        Math.min(EMPTY_HISTORY_CHECK_MS, timeoutMs),
      );
    }

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    if (options.trigger) {
      void options.trigger().catch((error: unknown) => {
        done(error instanceof Error ? error : new Error(String(error)));
      });
    } else {
      void chrome.tabs
        .get(tabId)
        .then((current) => {
          if (settled) return;
          if (current.status === "complete") {
            done();
          } else if (waitUntil === "domcontentloaded") {
            tryProbeDomContentLoaded();
          }
        })
        .catch(() => undefined);
    }
  });
};

const createTab = async (requestId: string, rawUrl: string, active = false) => {
  const link = send;
  if (!link) return;
  if (paused) {
    link({ type: "tabCreated", requestId, error: "Ambly browser automation is paused." });
    return;
  }

  const url = rawUrl.trim().length === 0 ? "about:blank" : rawUrl.trim();
  if (!isAllowedNavigationUrl(url)) {
    link({ type: "tabCreated", requestId, error: `Navigation to ${url} is not allowed.` });
    return;
  }
  if (isDomainBlocked(url, blockedDomains)) {
    link({
      type: "tabCreated",
      requestId,
      error: "Domain is blocked by Ambly extension settings.",
    });
    return;
  }

  let tabId: number | undefined;
  suppressSelfReconcile++;
  try {
    const tab = await createTabInBestWindow(url, active);
    tabId = tab.id;
    if (tabId === undefined) throw new Error("The browser did not return a tab id.");
    const groupId = await ensureTabInAmblyGroup(tabId, tab.windowId);
    if (send !== link) {
      await chrome.tabs.remove(tabId).catch(() => undefined);
      return;
    }
    const latest = await chrome.tabs.get(tabId).catch(() => ({ ...tab, groupId, active }));
    const info = tabInfo(tabId, { ...latest, groupId }, url);
    shared.set(tabId, info);
    // tabAdded first, so the server knows the target before tabCreated resolves.
    link({ type: "tabAdded", tab: info });
    link({ type: "tabCreated", requestId, tabId, tab: info });
    recordActivity("createTab", true, tabId, url);
    clearScheduledReconcile();
    publish();
  } catch (error) {
    if (tabId !== undefined) await chrome.tabs.remove(tabId).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    recordActivity("createTab", false, undefined, message);
    if (send === link) link({ type: "tabCreated", requestId, error: message });
  } finally {
    suppressSelfReconcile = Math.max(0, suppressSelfReconcile - 1);
  }
};

const createTabs = async (
  requestId: string,
  rawUrls: ReadonlyArray<string>,
  active = false,
  waitUntil: "none" | "domcontentloaded" | "load" = "none",
  rawTimeoutMs?: number,
) => {
  const link = send;
  if (!link) return;
  const timeoutMs =
    typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.min(rawTimeoutMs, 60_000)
      : 15_000;

  type CreateTabsItem = {
    url: string;
    tabId?: number;
    tab?: BrowserExtensionTab;
    error?: string;
  };

  if (paused) {
    link({
      type: "tabsCreated",
      requestId,
      results: rawUrls.map((url) => ({
        url: url.trim() || "about:blank",
        error: "Ambly browser automation is paused.",
      })),
    });
    return;
  }

  const results: CreateTabsItem[] = [];
  const validItems: Array<{ readonly index: number; readonly url: string }> = [];

  for (let i = 0; i < rawUrls.length; i++) {
    const raw = rawUrls[i] ?? "";
    const url = raw.trim().length === 0 ? "about:blank" : raw.trim();
    if (!isAllowedNavigationUrl(url)) {
      results.push({ url, error: `Navigation to ${url} is not allowed.` });
      continue;
    }
    if (isDomainBlocked(url, blockedDomains)) {
      results.push({ url, error: "Domain is blocked by Ambly extension settings." });
      continue;
    }
    results.push({ url });
    validItems.push({ index: i, url });
  }

  if (validItems.length === 0) {
    link({ type: "tabsCreated", requestId, results });
    return;
  }

  const createdEntries: Array<{
    readonly index: number;
    readonly url: string;
    readonly tabId: number;
    readonly windowId: number;
    readonly groupId: number;
  }> = [];

  await runSerial(async () => {
    if (send !== link || paused) {
      for (const item of validItems) {
        results[item.index] = {
          url: item.url,
          error: paused ? "Ambly browser automation is paused." : "Extension disconnected.",
        };
      }
      return;
    }

    suppressSelfReconcile++;
    try {
      let targetWindowId = await findTargetWindowId();
      const rawCreated: Array<{
        readonly index: number;
        readonly url: string;
        readonly tab?: chrome.tabs.Tab;
        readonly error?: string;
      }> = [];

      let startOffset = 0;
      if (targetWindowId === undefined) {
        const first = validItems[0]!;
        try {
          const firstTab = await createTabInBestWindow(first.url, active);
          targetWindowId = firstTab.windowId;
          rawCreated.push({ index: first.index, url: first.url, tab: firstTab });
        } catch (error) {
          rawCreated.push({
            index: first.index,
            url: first.url,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        startOffset = 1;
      }

      const rest = validItems.slice(startOffset);
      if (rest.length > 0) {
        const parallelCreated = await Promise.all(
          rest.map(async (item, offset) => {
            const shouldActivate = active && startOffset === 0 && offset === 0;
            try {
              const tab =
                targetWindowId !== undefined
                  ? await chrome.tabs.create({
                      url: item.url,
                      active: shouldActivate,
                      windowId: targetWindowId,
                    })
                  : await createTabInBestWindow(item.url, shouldActivate);
              return { index: item.index, url: item.url, tab };
            } catch (error) {
              return {
                index: item.index,
                url: item.url,
                error: error instanceof Error ? error.message : String(error),
              };
            }
          }),
        );
        rawCreated.push(...parallelCreated);
      }

      // Group all created tabs per window in a single chrome.tabs.group call.
      const tabsByWindow = new Map<
        number,
        Array<{ readonly index: number; readonly url: string; readonly tab: chrome.tabs.Tab }>
      >();
      for (const entry of rawCreated) {
        if (entry.error !== undefined || !entry.tab || entry.tab.id === undefined) {
          results[entry.index] = {
            url: entry.url,
            error: entry.error ?? "The browser did not return a tab id.",
          };
          continue;
        }
        const list = tabsByWindow.get(entry.tab.windowId) ?? [];
        list.push({ index: entry.index, url: entry.url, tab: entry.tab });
        tabsByWindow.set(entry.tab.windowId, list);
      }

      for (const [windowId, groupItems] of tabsByWindow.entries()) {
        const ids = groupItems.map((item) => item.tab.id!);
        try {
          const groupId = await ensureTabsInAmblyGroup(ids, windowId);
          for (const item of groupItems) {
            const tabId = item.tab.id!;
            const info = tabInfo(tabId, { ...item.tab, groupId }, item.url);
            shared.set(tabId, info);
            link({ type: "tabAdded", tab: info });
            results[item.index] = { url: item.url, tabId, tab: info };
            createdEntries.push({
              index: item.index,
              url: item.url,
              tabId,
              windowId,
              groupId,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          await chrome.tabs.remove(ids).catch(() => undefined);
          for (const item of groupItems) {
            results[item.index] = { url: item.url, error: message };
          }
        }
      }

      clearScheduledReconcile();
      publish();
    } finally {
      suppressSelfReconcile = Math.max(0, suppressSelfReconcile - 1);
    }
  });

  if (waitUntil !== "none" && createdEntries.length > 0 && send === link) {
    await Promise.allSettled(
      createdEntries.map(async (entry) => {
        if (entry.url === "about:blank") return;
        try {
          await waitForTabReady(entry.tabId, waitUntil, timeoutMs);
        } catch {
          // Return best-effort tab metadata even if a slow subresource times out.
        }
        const latest = await chrome.tabs.get(entry.tabId).catch(() => undefined);
        if (!latest) return;
        if (isTabUrlBlocked(latest) || !isAttachable(latest.url || latest.pendingUrl || "")) {
          unshare(entry.tabId);
          cleanupTabState(entry.tabId);
          await safeDetach(entry.tabId);
          results[entry.index] = {
            url: entry.url,
            error: "Domain is blocked by Ambly extension settings.",
          };
          publish();
          return;
        }
        const updated = tabInfo(entry.tabId, { ...latest, groupId: entry.groupId }, entry.url);
        const existing = shared.get(entry.tabId);
        if (existing && !sameTab(existing, updated)) {
          shared.set(entry.tabId, updated);
          if (!paused) link({ type: "tabUpdated", tab: updated });
        }
        results[entry.index] = { url: entry.url, tabId: entry.tabId, tab: updated };
      }),
    );
  }

  recordActivity("createTabs", true, createdEntries[0]?.tabId, `${createdEntries.length} tabs`);
  if (send === link) {
    link({ type: "tabsCreated", requestId, results });
  }
};

const closeTab = async (requestId: string | undefined, tabId: number) => {
  const link = send;
  if (paused) {
    if (requestId !== undefined) {
      link?.({
        type: "tabClosed",
        requestId,
        closed: false,
        error: "Ambly browser automation is paused.",
      });
    }
    return;
  }
  const verified = await verifyLiveSharedTab(tabId);
  if (!verified.ok) {
    if (requestId !== undefined) {
      link?.({ type: "tabClosed", requestId, closed: false, error: verified.message });
    }
    return;
  }
  try {
    await chrome.tabs.remove(tabId);
    unshare(tabId);
    cleanupTabState(tabId);
    publish();
    recordActivity("closeTab", true, tabId);
    if (requestId !== undefined) link?.({ type: "tabClosed", requestId, closed: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordActivity("closeTab", false, tabId, message);
    if (requestId !== undefined) {
      link?.({ type: "tabClosed", requestId, closed: false, error: message });
    }
  }
};

const closeTabs = async (requestId: string, tabIds: ReadonlyArray<number>) => {
  const link = send;
  if (!link) return;
  if (paused) {
    link({
      type: "tabsClosed",
      requestId,
      results: tabIds.map((tabId) => ({
        tabId,
        closed: false,
        error: "Ambly browser automation is paused.",
      })),
    });
    return;
  }

  const results: Array<{ tabId: number; closed: boolean; error?: string }> = [];
  const validIndices = new Map<number, number>();
  const validIds: number[] = [];

  for (let i = 0; i < tabIds.length; i++) {
    const tabId = tabIds[i]!;
    if (validIndices.has(tabId)) {
      results.push({ tabId, closed: true });
      continue;
    }
    const verified = await verifyLiveSharedTab(tabId);
    if (!verified.ok) {
      results.push({ tabId, closed: false, error: verified.message });
      continue;
    }
    validIndices.set(tabId, i);
    validIds.push(tabId);
    results.push({ tabId, closed: true });
  }

  if (validIds.length > 0) {
    try {
      await chrome.tabs.remove(validIds);
      for (const tabId of validIds) {
        unshare(tabId);
        cleanupTabState(tabId);
      }
    } catch {
      for (const tabId of validIds) {
        const idx = validIndices.get(tabId)!;
        try {
          await chrome.tabs.remove(tabId);
          unshare(tabId);
          cleanupTabState(tabId);
        } catch (error) {
          results[idx] = {
            tabId,
            closed: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }
    publish();
    recordActivity("closeTabs", true, validIds[0], `${validIds.length} tabs`);
  }

  if (send === link) {
    link({ type: "tabsClosed", requestId, results });
  }
};

const unshareTab = async (requestId: string | undefined, tabId: number) => {
  const link = send;
  const known = shared.has(tabId);
  if (!known) {
    if (requestId !== undefined) {
      link?.({ type: "tabUnshared", requestId, unshared: false, error: "Tab is not shared." });
    }
    return;
  }
  try {
    await chrome.tabs.ungroup(tabId).catch(() => undefined);
    unshare(tabId);
    cleanupTabState(tabId);
    await safeDetach(tabId);
    publish();
    recordActivity("unshareTab", true, tabId);
    if (requestId !== undefined) link?.({ type: "tabUnshared", requestId, unshared: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordActivity("unshareTab", false, tabId, message);
    if (requestId !== undefined) {
      link?.({ type: "tabUnshared", requestId, unshared: false, error: message });
    }
  }
};

const activateTab = async (requestId: string | undefined, tabId: number, focusWindow = false) => {
  const link = send;
  if (paused) {
    if (requestId !== undefined) {
      link?.({
        type: "tabActivated",
        requestId,
        error: "Ambly browser automation is paused.",
      });
    }
    return;
  }
  const verified = await verifyLiveSharedTab(tabId);
  if (!verified.ok) {
    if (requestId !== undefined) {
      link?.({ type: "tabActivated", requestId, error: verified.message });
    }
    return;
  }
  try {
    const tab = await chrome.tabs.update(tabId, { active: true });
    if (focusWindow && tab) {
      await chrome.windows.update(tab.windowId, { focused: true });
    }
    if (tab) {
      for (const [id, existing] of shared) {
        if (existing.windowId !== tab.windowId) continue;
        const shouldBeActive = id === tabId;
        if (existing.active !== shouldBeActive) {
          const updated = { ...existing, active: shouldBeActive };
          shared.set(id, updated);
          if (!paused) link?.({ type: "tabUpdated", tab: updated });
        }
      }
    }
    recordActivity("activateTab", true, tabId);
    if (requestId !== undefined) link?.({ type: "tabActivated", requestId });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordActivity("activateTab", false, tabId, message);
    if (requestId !== undefined) link?.({ type: "tabActivated", requestId, error: message });
  }
};

const setTabWatching = async (tabId: number, watching: boolean) => {
  if (!watching) {
    watchingTabs.delete(tabId);
    if (attachedDebuggers.has(tabId)) touchDebuggerActivity(tabId);
    return;
  }
  if (paused) return;
  const verified = await verifyLiveSharedTab(tabId);
  if (!verified.ok) return;
  watchingTabs.add(tabId);
  void ensureDebugger(tabId);
};

/** Detaches chrome.debugger once no client retains the tab, clearing overrides and the yellow banner. */
const releaseTab = (tabId: number) => {
  watchingTabs.delete(tabId);
  if (!attachedDebuggers.has(tabId) || releasing.has(tabId)) return;
  const released = new Promise<void>((resolve) =>
    serial(async () => {
      try {
        await safeDetach(tabId);
      } finally {
        releasing.delete(tabId);
        resolve();
      }
    }),
  );
  releasing.set(tabId, released);
};

const parseModifierBitmask = (modifiers: unknown): number => {
  if (typeof modifiers === "number" && Number.isFinite(modifiers)) {
    return modifiers;
  }
  if (!Array.isArray(modifiers)) return 0;
  let mask = 0;
  for (const mod of modifiers) {
    if (typeof mod !== "string") continue;
    const bit = MODIFIER_BITS[mod.trim().toLowerCase()];
    if (bit !== undefined) mask |= bit;
  }
  return mask;
};

const describeSingleKey = (rawKey: string): KeyDescriptor => {
  const named = NAMED_KEYS[rawKey.toLowerCase()];
  if (named) return named;
  const punct = PUNCTUATION_KEYS[rawKey];
  if (punct) return punct;
  if (rawKey.length === 1) {
    const codePoint = rawKey.charCodeAt(0);
    if (codePoint >= 97 && codePoint <= 122) {
      const upper = rawKey.toUpperCase();
      return { key: rawKey, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: rawKey };
    }
    if (codePoint >= 65 && codePoint <= 90) {
      return {
        key: rawKey,
        code: `Key${rawKey}`,
        keyCode: codePoint,
        text: rawKey,
        shift: true,
      };
    }
    if (codePoint >= 48 && codePoint <= 57) {
      return { key: rawKey, code: `Digit${rawKey}`, keyCode: codePoint, text: rawKey };
    }
    return { key: rawKey, code: "", keyCode: codePoint, text: rawKey };
  }
  return { key: rawKey, code: rawKey, keyCode: 0 };
};

const parseKeyChord = (
  input: string,
  isMac: boolean,
): {
  readonly descriptor: KeyDescriptor;
  readonly modifiers: number;
  readonly commands?: ReadonlyArray<string>;
} => {
  if (input === " ") {
    return { descriptor: describeSingleKey(" "), modifiers: 0 };
  }
  const trimmed = input.trim();
  if (trimmed === "+") {
    return { descriptor: describeSingleKey("+"), modifiers: 8 };
  }
  const parts = trimmed.split("+");
  const tokens: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    if (part === "" && i === parts.length - 1 && tokens.length > 0) {
      tokens.push("+");
    } else if (part.length > 0) {
      tokens.push(part);
    }
  }
  const keyToken = tokens.pop() ?? trimmed;
  let modifiers = 0;
  for (const token of tokens) {
    const bit = MODIFIER_BITS[token.trim().toLowerCase()];
    if (bit !== undefined) modifiers |= bit;
  }
  const descriptor = describeSingleKey(keyToken);
  if (descriptor.shift) modifiers |= 8;

  // Chromium CDP on macOS needs explicit editing commands for Meta shortcuts to fire inside editors.
  let commands: ReadonlyArray<string> | undefined;
  const primaryShortcutMod = isMac ? 4 : 2;
  const lowerKey = descriptor.key.toLowerCase();
  if ((modifiers & primaryShortcutMod) !== 0 && (modifiers & 1) === 0) {
    const hasShift = (modifiers & 8) !== 0;
    if (!hasShift && lowerKey === "a") commands = ["selectAll"];
    else if (!hasShift && lowerKey === "c") commands = ["copy"];
    else if (!hasShift && lowerKey === "x") commands = ["cut"];
    else if (!hasShift && lowerKey === "v") commands = ["paste"];
    else if (!hasShift && lowerKey === "z") commands = ["undo"];
    else if (hasShift && lowerKey === "z") commands = ["redo"];
  }

  return { descriptor, modifiers, ...(commands === undefined ? {} : { commands }) };
};

const resolveKeySpec = (params: Record<string, unknown>, isMac: boolean): ResolvedKeySpec => {
  const rawKey = typeof params["key"] === "string" ? params["key"] : "";
  const hasExplicitFields =
    typeof params["code"] === "string" ||
    typeof params["windowsVirtualKeyCode"] === "number" ||
    typeof params["text"] === "string" ||
    Array.isArray(params["commands"]);

  if (hasExplicitFields) {
    const fallback = describeSingleKey(rawKey);
    const modifiers = parseModifierBitmask(params["modifiers"]);
    const commands = Array.isArray(params["commands"])
      ? params["commands"].filter((c): c is string => typeof c === "string")
      : undefined;
    const text = typeof params["text"] === "string" ? params["text"] : undefined;
    return {
      key: rawKey || fallback.key,
      code: typeof params["code"] === "string" ? params["code"] : fallback.code,
      windowsVirtualKeyCode:
        typeof params["windowsVirtualKeyCode"] === "number" &&
        Number.isFinite(params["windowsVirtualKeyCode"])
          ? params["windowsVirtualKeyCode"]
          : fallback.keyCode,
      modifiers,
      ...(text === undefined ? {} : { text }),
      ...(commands && commands.length > 0 ? { commands } : {}),
    };
  }

  const parsed = parseKeyChord(rawKey, isMac);
  const extraMods = parseModifierBitmask(params["modifiers"]);
  return {
    key: parsed.descriptor.key,
    code: parsed.descriptor.code,
    windowsVirtualKeyCode: parsed.descriptor.keyCode,
    modifiers: parsed.modifiers | extraMods,
    ...(parsed.descriptor.text === undefined ? {} : { text: parsed.descriptor.text }),
    ...(parsed.commands === undefined ? {} : { commands: parsed.commands }),
  };
};

const dispatchKeyLocal = async (tabId: number, spec: ResolvedKeySpec) => {
  const hasNonShiftMod = (spec.modifiers & (1 | 2 | 4)) !== 0;
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
    modifiers: spec.modifiers,
    ...(spec.commands === undefined ? {} : { commands: spec.commands }),
  });
  if (spec.text !== undefined && spec.text.length > 0 && !hasNonShiftMod) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
      type: "char",
      text: spec.text,
      unmodifiedText: spec.text,
      modifiers: spec.modifiers,
    });
  }
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    nativeVirtualKeyCode: spec.windowsVirtualKeyCode,
    modifiers: spec.modifiers,
  });
};

const dispatchMouseClickLocal = async (
  tabId: number,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  clickCount: number,
  modifiers: number,
) => {
  const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;
  await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    modifiers,
  });
  for (let i = 1; i <= clickCount; i++) {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: i,
      modifiers,
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: i,
      modifiers,
    });
  }
};

const formatOccludedMessage = (
  targetLabel: string,
  x: number,
  y: number,
  occludedBy: Record<string, unknown>,
): string => {
  const tag = typeof occludedBy["tag"] === "string" ? occludedBy["tag"] : "element";
  const role = typeof occludedBy["role"] === "string" ? occludedBy["role"] : "";
  const name = typeof occludedBy["name"] === "string" ? occludedBy["name"] : "";
  const text = typeof occludedBy["text"] === "string" ? occludedBy["text"] : "";
  const parts = [
    `<${tag}>`,
    role ? `role="${role}"` : "",
    name ? `name="${name}"` : "",
    text ? `text="${text}"` : "",
  ].filter((part) => part.length > 0);
  return `Target (${targetLabel}) at (${x}, ${y}) is occluded by ${parts.join(" ")}. Dismiss the overlay, modal, or cookie banner first, or pass force=true.`;
};

const parseResolvedPoint = (
  raw: unknown,
  ref: string | undefined,
  selector: string | undefined,
  checkOcclusion: boolean,
): {
  readonly x: number;
  readonly y: number;
  readonly ref?: string;
  readonly tag?: string;
  readonly role?: string;
  readonly name?: string;
  readonly unsafeHref?: string;
  readonly linkHref?: string;
} => {
  const resolved = isRecord(raw) ? raw : undefined;
  if (resolved?.["found"] !== true) {
    throw new Error(
      typeof resolved?.["reason"] === "string"
        ? resolved["reason"]
        : "Target element not found. Call snapshot or find to refresh element refs.",
    );
  }
  const x = resolved["x"];
  const y = resolved["y"];
  if (typeof x !== "number" || typeof y !== "number") {
    throw new Error("Resolved element has no valid viewport coordinates.");
  }
  const occludedBy = isRecord(resolved["occludedBy"]) ? resolved["occludedBy"] : undefined;
  if (checkOcclusion && occludedBy !== undefined) {
    const label =
      typeof resolved["ref"] === "string" ? resolved["ref"] : (ref ?? selector ?? "element");
    throw new Error(formatOccludedMessage(label, x, y, occludedBy));
  }
  return {
    x,
    y,
    ...(typeof resolved["ref"] === "string" ? { ref: resolved["ref"] } : {}),
    ...(typeof resolved["tag"] === "string" ? { tag: resolved["tag"] } : {}),
    ...(typeof resolved["role"] === "string" ? { role: resolved["role"] } : {}),
    ...(typeof resolved["name"] === "string" ? { name: resolved["name"] } : {}),
    ...(typeof resolved["unsafeHref"] === "string" ? { unsafeHref: resolved["unsafeHref"] } : {}),
    ...(typeof resolved["linkHref"] === "string" ? { linkHref: resolved["linkHref"] } : {}),
  };
};

const runClickAction = async (tabId: number, params: Record<string, unknown>) => {
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;
  const force = params["force"] === true;

  let target: {
    readonly x: number;
    readonly y: number;
    readonly ref?: string;
    readonly tag?: string;
    readonly role?: string;
    readonly name?: string;
  };

  if (ref !== undefined || selector !== undefined) {
    const [resolvedRaw, attachRes] = await Promise.all([
      invokePageAgent(
        tabId,
        "resolveRef",
        {
          ...(ref === undefined ? {} : { ref }),
          ...(selector === undefined ? {} : { selector }),
          scrollIntoView: true,
        },
        ACTION_INDICATOR_LABELS["click"],
      ),
      ensureDebugger(tabId),
    ]);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    const resolvedPoint = parseResolvedPoint(resolvedRaw, ref, selector, !force);
    if (resolvedPoint.unsafeHref !== undefined) {
      throw new Error(`Refusing to click link with disallowed URL: ${resolvedPoint.unsafeHref}`);
    }
    if (
      resolvedPoint.linkHref !== undefined &&
      isDomainBlocked(resolvedPoint.linkHref, blockedDomains)
    ) {
      let hostLabel = resolvedPoint.linkHref;
      try {
        hostLabel = new URL(resolvedPoint.linkHref).hostname || resolvedPoint.linkHref;
      } catch {
        // Keep raw linkHref if URL parsing fails.
      }
      throw new Error(`Blocked link target domain: ${hostLabel}`);
    }
    target = resolvedPoint;
  } else if (typeof params["x"] === "number" && typeof params["y"] === "number") {
    const attachRes = await ensureDebugger(tabId);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    target = { x: Math.round(params["x"]), y: Math.round(params["y"]) };
  } else {
    throw new Error("Provide ref, selector, or both x and y coordinates.");
  }

  const button =
    params["button"] === "right" || params["button"] === "middle" ? params["button"] : "left";
  const clickCount =
    typeof params["clickCount"] === "number" && Number.isFinite(params["clickCount"])
      ? Math.min(3, Math.max(1, Math.floor(params["clickCount"])))
      : 1;
  const modifiers = parseModifierBitmask(params["modifiers"]);

  const raced = await raceWithDialog(tabId, () =>
    dispatchMouseClickLocal(tabId, target.x, target.y, button, clickCount, modifiers),
  );
  touchDebuggerActivity(tabId);

  return {
    clicked: true,
    x: target.x,
    y: target.y,
    ...(target.ref === undefined ? {} : { ref: target.ref }),
    ...(target.tag === undefined ? {} : { tag: target.tag }),
    ...(target.role === undefined ? {} : { role: target.role }),
    ...(target.name === undefined ? {} : { name: target.name }),
    ...(raced.kind === "dialog"
      ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
      : {}),
  };
};

const runHoverAction = async (tabId: number, params: Record<string, unknown>) => {
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;

  let target: { readonly x: number; readonly y: number; readonly ref?: string };
  if (ref !== undefined || selector !== undefined) {
    const [resolvedRaw, attachRes] = await Promise.all([
      invokePageAgent(
        tabId,
        "resolveRef",
        {
          ...(ref === undefined ? {} : { ref }),
          ...(selector === undefined ? {} : { selector }),
          scrollIntoView: true,
        },
        ACTION_INDICATOR_LABELS["hover"],
      ),
      ensureDebugger(tabId),
    ]);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    target = parseResolvedPoint(resolvedRaw, ref, selector, false);
  } else if (typeof params["x"] === "number" && typeof params["y"] === "number") {
    const attachRes = await ensureDebugger(tabId);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    target = { x: Math.round(params["x"]), y: Math.round(params["y"]) };
  } else {
    throw new Error("Provide ref, selector, or both x and y coordinates.");
  }

  const raced = await raceWithDialog(tabId, () =>
    chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: target.x,
      y: target.y,
    }),
  );
  touchDebuggerActivity(tabId);

  return {
    hovered: true,
    x: target.x,
    y: target.y,
    ...(target.ref === undefined ? {} : { ref: target.ref }),
    ...(raced.kind === "dialog"
      ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
      : {}),
  };
};

const runPressKeyAction = async (tabId: number, params: Record<string, unknown>) => {
  const rawKey = typeof params["key"] === "string" ? params["key"] : "";
  if (rawKey.length === 0) {
    throw new Error("pressKey requires a non-empty key.");
  }
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;

  if (ref !== undefined || selector !== undefined) {
    const [focusRaw, attachRes] = await Promise.all([
      invokePageAgent(
        tabId,
        "focus",
        {
          ...(ref === undefined ? {} : { ref }),
          ...(selector === undefined ? {} : { selector }),
        },
        ACTION_INDICATOR_LABELS["pressKey"],
      ),
      ensureDebugger(tabId),
    ]);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    if (isRecord(focusRaw) && focusRaw["found"] === false) {
      throw new Error(
        typeof focusRaw["reason"] === "string" ? focusRaw["reason"] : "Target element not found.",
      );
    }
  } else {
    const attachRes = await ensureDebugger(tabId);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
  }

  const spec = resolveKeySpec(params, isMacPlatform());
  const raced = await raceWithDialog(tabId, () => dispatchKeyLocal(tabId, spec));
  touchDebuggerActivity(tabId);

  return {
    pressed: rawKey,
    ...(raced.kind === "dialog"
      ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
      : {}),
  };
};

const runDragAction = async (tabId: number, params: Record<string, unknown>) => {
  const sourceRef = typeof params["sourceRef"] === "string" ? params["sourceRef"] : undefined;
  const sourceSelector =
    typeof params["sourceSelector"] === "string" ? params["sourceSelector"] : undefined;
  const targetRef = typeof params["targetRef"] === "string" ? params["targetRef"] : undefined;
  const targetSelector =
    typeof params["targetSelector"] === "string" ? params["targetSelector"] : undefined;

  let start: { readonly x: number; readonly y: number };
  if (sourceRef !== undefined || sourceSelector !== undefined) {
    const [startRaw, attachRes] = await Promise.all([
      invokePageAgent(
        tabId,
        "resolveRef",
        {
          ...(sourceRef === undefined ? {} : { ref: sourceRef }),
          ...(sourceSelector === undefined ? {} : { selector: sourceSelector }),
          scrollIntoView: true,
        },
        ACTION_INDICATOR_LABELS["drag"],
      ),
      ensureDebugger(tabId),
    ]);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    start = parseResolvedPoint(startRaw, sourceRef, sourceSelector, false);
  } else if (typeof params["startX"] === "number" && typeof params["startY"] === "number") {
    const attachRes = await ensureDebugger(tabId);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    start = { x: Math.round(params["startX"]), y: Math.round(params["startY"]) };
  } else {
    throw new Error("Provide sourceRef, sourceSelector, or startX/startY.");
  }

  let end: { readonly x: number; readonly y: number };
  if (targetRef !== undefined || targetSelector !== undefined) {
    const endRaw = await invokePageAgent(tabId, "resolveRef", {
      ...(targetRef === undefined ? {} : { ref: targetRef }),
      ...(targetSelector === undefined ? {} : { selector: targetSelector }),
      scrollIntoView: false,
    });
    end = parseResolvedPoint(endRaw, targetRef, targetSelector, false);
  } else if (typeof params["endX"] === "number" && typeof params["endY"] === "number") {
    end = { x: Math.round(params["endX"]), y: Math.round(params["endY"]) };
  } else {
    throw new Error("Provide targetRef, targetSelector, or endX/endY.");
  }

  const stepCount =
    typeof params["steps"] === "number" && Number.isFinite(params["steps"])
      ? Math.min(30, Math.max(2, Math.floor(params["steps"])))
      : 10;

  const raced = await raceWithDialog(tabId, async () => {
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: start.x,
      y: start.y,
    });
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: start.x,
      y: start.y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    for (let i = 1; i <= stepCount; i++) {
      if (openDialogs.has(tabId)) return;
      const cx = Math.round(start.x + ((end.x - start.x) * i) / stepCount);
      const cy = Math.round(start.y + ((end.y - start.y) * i) / stepCount);
      await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: cx,
        y: cy,
        button: "left",
        buttons: 1,
      });
      await delayMs(10);
    }
    if (openDialogs.has(tabId)) return;
    await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: end.x,
      y: end.y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  });
  touchDebuggerActivity(tabId);

  return {
    dragged: true,
    from: { x: start.x, y: start.y },
    to: { x: end.x, y: end.y },
    steps: stepCount,
    ...(raced.kind === "dialog"
      ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
      : {}),
  };
};

const dispatchCdpTextInput = async (
  tabId: number,
  options: {
    readonly value: string;
    readonly clear: boolean;
    readonly slowly: boolean;
    readonly pressEnter: boolean;
    readonly isMac: boolean;
  },
) => {
  if (options.clear) {
    const selectAll = parseKeyChord(options.isMac ? "Meta+a" : "Control+a", options.isMac);
    await dispatchKeyLocal(tabId, {
      key: selectAll.descriptor.key,
      code: selectAll.descriptor.code,
      windowsVirtualKeyCode: selectAll.descriptor.keyCode,
      modifiers: selectAll.modifiers,
      ...(selectAll.commands === undefined ? {} : { commands: selectAll.commands }),
    });
    const backspace = describeSingleKey("Backspace");
    await dispatchKeyLocal(tabId, {
      key: backspace.key,
      code: backspace.code,
      windowsVirtualKeyCode: backspace.keyCode,
      modifiers: 0,
    });
  }
  if (options.slowly) {
    const normalized = options.value.replace(/\r\n/g, "\n");
    for (const ch of Array.from(normalized)) {
      if (openDialogs.has(tabId)) return;
      if (ch === "\n" || ch === "\r") {
        const enter = describeSingleKey("Enter");
        await dispatchKeyLocal(tabId, {
          key: enter.key,
          code: enter.code,
          windowsVirtualKeyCode: enter.keyCode,
          modifiers: 0,
          ...(enter.text === undefined ? {} : { text: enter.text }),
        });
      } else if (ch.length > 1) {
        await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text: ch });
      } else {
        const desc = describeSingleKey(ch);
        await dispatchKeyLocal(tabId, {
          key: desc.key,
          code: desc.code,
          windowsVirtualKeyCode: desc.keyCode,
          modifiers: desc.shift ? 8 : 0,
          ...(desc.text === undefined ? {} : { text: desc.text }),
        });
      }
      await delayMs(15);
    }
  } else if (options.value.length > 0) {
    await chrome.debugger.sendCommand({ tabId }, "Input.insertText", { text: options.value });
  }
  if (options.pressEnter && !openDialogs.has(tabId)) {
    const enter = describeSingleKey("Enter");
    await dispatchKeyLocal(tabId, {
      key: enter.key,
      code: enter.code,
      windowsVirtualKeyCode: enter.keyCode,
      modifiers: 0,
      ...(enter.text === undefined ? {} : { text: enter.text }),
    });
  }
};

const runCdpFillAction = async (tabId: number, params: Record<string, unknown>) => {
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;
  const value =
    typeof params["value"] === "string" ? params["value"] : String(params["value"] ?? "");
  const clear = params["clear"] !== false;
  const submit = params["submit"] === true;
  const pressEnter = params["pressEnter"] === true;
  const slowly = params["slowly"] === true;

  if (ref === undefined && selector === undefined) {
    const attachRes = await ensureDebugger(tabId);
    if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    const isMac = isMacPlatform();
    const shouldPressEnter = pressEnter || submit;
    const raced = await raceWithDialog(tabId, () =>
      dispatchCdpTextInput(tabId, {
        value,
        clear,
        slowly,
        pressEnter: shouldPressEnter,
        isMac,
      }),
    );
    touchDebuggerActivity(tabId);
    return {
      filled: true,
      usedCdp: true,
      focusedElement: true,
      ...(shouldPressEnter ? { pressedEnter: true } : {}),
      ...(raced.kind === "dialog"
        ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
        : {}),
    };
  }

  const raw = await invokePageAgent(
    tabId,
    "fill",
    {
      ...(ref === undefined ? {} : { ref }),
      ...(selector === undefined ? {} : { selector }),
      value,
      clear,
      submit,
      pressEnter,
      slowly,
    },
    ACTION_INDICATOR_LABELS["cdpFill"],
  );

  const record = isRecord(raw) ? raw : undefined;
  const needsCdpInput = record?.["needsCdpInput"] === true;
  const needsEnterKey = record?.["needsEnterKey"] === true || pressEnter;

  if (!needsCdpInput && !needsEnterKey) {
    return {
      filled: true,
      usedCdp: false,
      ...(typeof record?.["tag"] === "string" ? { tag: record["tag"] } : {}),
      ...(typeof record?.["type"] === "string" ? { type: record["type"] } : {}),
    };
  }

  const attachRes = await ensureDebugger(tabId);
  if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
  const isMac = isMacPlatform();

  const raced = await raceWithDialog(tabId, async () => {
    if (needsCdpInput) {
      const x = record?.["x"];
      const y = record?.["y"];
      if (typeof x === "number" && typeof y === "number") {
        await dispatchMouseClickLocal(tabId, x, y, "left", 1, 0);
      }
      await dispatchCdpTextInput(tabId, {
        value,
        clear,
        slowly,
        pressEnter: needsEnterKey || submit,
        isMac,
      });
    } else if (needsEnterKey) {
      const enter = describeSingleKey("Enter");
      await dispatchKeyLocal(tabId, {
        key: enter.key,
        code: enter.code,
        windowsVirtualKeyCode: enter.keyCode,
        modifiers: 0,
        ...(enter.text === undefined ? {} : { text: enter.text }),
      });
    }
  });
  touchDebuggerActivity(tabId);

  return {
    filled: true,
    usedCdp: needsCdpInput,
    ...(needsEnterKey ? { pressedEnter: true } : {}),
    ...(raced.kind === "dialog"
      ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
      : {}),
  };
};

const runScrollAction = async (tabId: number, params: Record<string, unknown>) => {
  const direction = typeof params["direction"] === "string" ? params["direction"] : "down";
  const isWheelDirection =
    direction === "up" || direction === "down" || direction === "left" || direction === "right";
  const useWheel = params["useWheel"] === true;
  const hasToRef = typeof params["toRef"] === "string" && params["toRef"].trim().length > 0;
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;

  const wheelAmount =
    typeof params["amount"] === "number" && Number.isFinite(params["amount"])
      ? Math.abs(Math.round(params["amount"]))
      : 500;
  const deltaX = direction === "right" ? wheelAmount : direction === "left" ? -wheelAmount : 0;
  const deltaY = direction === "down" ? wheelAmount : direction === "up" ? -wheelAmount : 0;

  if (useWheel && !hasToRef && isWheelDirection) {
    let x: number;
    let y: number;
    if (typeof params["x"] === "number" && typeof params["y"] === "number") {
      const attachRes = await ensureDebugger(tabId);
      if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
      x = Math.round(params["x"]);
      y = Math.round(params["y"]);
    } else if (ref !== undefined || selector !== undefined) {
      const [resolvedRaw, attachRes] = await Promise.all([
        invokePageAgent(
          tabId,
          "resolveRef",
          {
            ...(ref === undefined ? {} : { ref }),
            ...(selector === undefined ? {} : { selector }),
            scrollIntoView: true,
          },
          ACTION_INDICATOR_LABELS["scroll"],
        ),
        ensureDebugger(tabId),
      ]);
      if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
      const pt = parseResolvedPoint(resolvedRaw, ref, selector, false);
      x = pt.x;
      y = pt.y;
    } else {
      const attachRes = await ensureDebugger(tabId);
      if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
      const metrics = (await chrome.debugger
        .sendCommand({ tabId }, "Page.getLayoutMetrics")
        .catch(() => undefined)) as
        | { cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } }
        | undefined;
      x = Math.round((metrics?.cssLayoutViewport?.clientWidth ?? 800) / 2);
      y = Math.round((metrics?.cssLayoutViewport?.clientHeight ?? 600) / 2);
    }

    const raced = await raceWithDialog(tabId, () =>
      chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX,
        deltaY,
      }),
    );
    touchDebuggerActivity(tabId);
    return {
      scrolled: true,
      usedWheel: true,
      x,
      y,
      deltaX,
      deltaY,
      ...(raced.kind === "dialog"
        ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
        : {}),
    };
  }

  const raw = await invokePageAgent(tabId, "scroll", params, ACTION_INDICATOR_LABELS["scroll"]);
  const record = isRecord(raw) ? raw : undefined;
  if (!hasToRef && isWheelDirection && record?.["moved"] === false) {
    const attachRes = await ensureDebugger(tabId);
    if (attachRes.ok) {
      const x =
        typeof params["x"] === "number"
          ? Math.round(params["x"])
          : typeof record["x"] === "number"
            ? Math.round(record["x"])
            : 400;
      const y =
        typeof params["y"] === "number"
          ? Math.round(params["y"])
          : typeof record["y"] === "number"
            ? Math.round(record["y"])
            : 300;
      const raced = await raceWithDialog(tabId, () =>
        chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
          type: "mouseWheel",
          x,
          y,
          deltaX,
          deltaY,
        }),
      );
      touchDebuggerActivity(tabId);
      return {
        ...record,
        usedWheel: true,
        x,
        y,
        deltaX,
        deltaY,
        ...(raced.kind === "dialog"
          ? { dialogOpened: { type: raced.dialog.type, message: raced.dialog.message } }
          : {}),
      };
    }
  }
  return raw;
};

const runEvaluateAction = async (tabId: number, params: Record<string, unknown>) => {
  const expression = typeof params["expression"] === "string" ? params["expression"] : "";
  if (expression.length === 0) throw new Error("evaluate requires an expression.");
  const attachRes = await ensureDebugger(tabId);
  if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
  const timeoutMs =
    typeof params["timeoutMs"] === "number" && Number.isFinite(params["timeoutMs"])
      ? Math.min(30_000, Math.max(500, Math.floor(params["timeoutMs"])))
      : 10_000;

  const raced = await raceWithDialog(tabId, () =>
    chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
      expression,
      awaitPromise: params["awaitPromise"] !== false,
      returnByValue: true,
      timeout: timeoutMs,
    }),
  );
  touchDebuggerActivity(tabId);

  if (raced.kind === "dialog") {
    return {
      result: { type: "undefined" },
      dialogOpened: { type: raced.dialog.type, message: raced.dialog.message },
    };
  }
  return isRecord(raced.value) ? raced.value : { result: { type: "undefined" } };
};

const isSameDocumentHashNavigation = (fromUrl: string, toUrl: string): boolean => {
  if (!URL.canParse(fromUrl) || !URL.canParse(toUrl)) return false;
  const from = new URL(fromUrl);
  const to = new URL(toUrl);
  return from.origin === to.origin && from.pathname === to.pathname && from.search === to.search;
};

const runNavigateAction = async (
  tabId: number,
  params: Record<string, unknown>,
  liveTab: chrome.tabs.Tab,
) => {
  const rawMode =
    typeof params["action"] === "string"
      ? params["action"]
      : typeof params["mode"] === "string"
        ? params["mode"]
        : typeof params["direction"] === "string"
          ? params["direction"]
          : "goto";
  const waitUntil =
    params["waitUntil"] === "none" ||
    params["waitUntil"] === "domcontentloaded" ||
    params["waitUntil"] === "load"
      ? params["waitUntil"]
      : "load";
  const timeoutMs =
    typeof params["timeoutMs"] === "number" && params["timeoutMs"] > 0
      ? Math.min(params["timeoutMs"], 60_000)
      : 15_000;

  let targetUrl: string | undefined;
  if (rawMode === "goto") {
    targetUrl = typeof params["url"] === "string" ? params["url"].trim() : "";
    if (!isAllowedNavigationUrl(targetUrl)) {
      throw new Error(`Navigation to ${targetUrl || "(empty)"} is not allowed.`);
    }
    if (isDomainBlocked(targetUrl, blockedDomains)) {
      throw new Error("Domain is blocked by Ambly extension settings.");
    }
  }

  const triggerNavigation = async () => {
    switch (rawMode) {
      case "back":
        await chrome.tabs.goBack(tabId);
        return;
      case "forward":
        await chrome.tabs.goForward(tabId);
        return;
      case "reload":
        await chrome.tabs.reload(tabId, { bypassCache: params["bypassCache"] === true });
        return;
      case "goto":
        await chrome.tabs.update(tabId, { url: targetUrl! });
        return;
      default:
        throw new Error(`Unknown navigate action: ${rawMode}`);
    }
  };

  const currentUrl = liveTab.url || liveTab.pendingUrl || "";
  const isHashOnlyGoto =
    rawMode === "goto" &&
    targetUrl !== undefined &&
    isSameDocumentHashNavigation(currentUrl, targetUrl);

  const raced = await raceWithDialog(tabId, async () => {
    if (waitUntil === "none") {
      await triggerNavigation();
      return;
    }
    if (isHashOnlyGoto) {
      await triggerNavigation();
      await delayMs(HASH_NAV_SETTLE_MS);
      return;
    }
    const prevNonce =
      waitUntil === "domcontentloaded" ? await stampNavigationNonce(tabId) : undefined;
    await waitForTabReady(tabId, waitUntil, timeoutMs, {
      trigger: triggerNavigation,
      checkEmptyHistory: rawMode === "back" || rawMode === "forward",
      initialUrl: currentUrl,
      ...(prevNonce === undefined ? {} : { prevNonce }),
    });
  });

  if (raced.kind === "dialog") {
    const current = await chrome.tabs.get(tabId).catch(() => liveTab);
    return {
      ...tabInfo(tabId, current, targetUrl ?? currentUrl),
      dialogOpened: { type: raced.dialog.type, message: raced.dialog.message },
    };
  }

  const finalTab = await chrome.tabs.get(tabId);
  const effectiveFinalUrl = finalTab.url || finalTab.pendingUrl || "";
  if (isTabUrlBlocked(finalTab) || !isAttachable(effectiveFinalUrl)) {
    unshare(tabId);
    cleanupTabState(tabId);
    await safeDetach(tabId);
    publish();
    throw new Error(
      isTabUrlBlocked(finalTab)
        ? "Navigation landed on a domain blocked by Ambly extension settings."
        : "Navigation landed on an unattachable page.",
    );
  }

  const info = tabInfo(tabId, finalTab, targetUrl ?? "");
  if (shared.has(tabId)) {
    shared.set(tabId, info);
    if (!paused) send?.({ type: "tabUpdated", tab: info });
  }
  return info;
};

const runDuplicateTabAction = async (
  tabId: number,
  params: Record<string, unknown>,
  liveTab: chrome.tabs.Tab,
) => {
  const link = send;
  return runSerial(async () => {
    if (paused) throw new Error("Ambly browser automation is paused.");
    const activeTabs = await chrome.tabs.query({ windowId: liveTab.windowId, active: true });
    const previousActiveId = activeTabs[0]?.id;

    suppressSelfReconcile++;
    try {
      const duplicated = await chrome.tabs.duplicate(tabId);
      if (!duplicated || duplicated.id === undefined) {
        throw new Error("Failed to duplicate tab.");
      }
      const newTabId = duplicated.id;
      const groupId = await ensureTabInAmblyGroup(newTabId, duplicated.windowId);
      if (params["active"] === true) {
        await chrome.tabs.update(newTabId, { active: true });
      } else if (previousActiveId !== undefined && previousActiveId !== newTabId) {
        await chrome.tabs.update(previousActiveId, { active: true }).catch(() => undefined);
      }
      const latest = await chrome.tabs.get(newTabId).catch(() => ({ ...duplicated, groupId }));
      const info = tabInfo(newTabId, { ...latest, groupId }, duplicated.url ?? "");
      if (send === link) {
        shared.set(newTabId, info);
        if (!paused) link?.({ type: "tabAdded", tab: info });
        clearScheduledReconcile();
        publish();
      }
      return info;
    } finally {
      suppressSelfReconcile = Math.max(0, suppressSelfReconcile - 1);
    }
  });
};

const waitForTabUrlIncludes = async (
  tabId: number,
  urlIncludes: string,
  timeoutMs: number,
): Promise<{
  readonly matched: boolean;
  readonly timedOut?: boolean;
  readonly elapsedMs: number;
}> => {
  const startedAt = Date.now();
  const initial = await chrome.tabs.get(tabId);
  if (isTabUrlBlocked(initial)) {
    throw new Error("Domain is blocked by Ambly extension settings.");
  }
  if ((initial.url ?? "").includes(urlIncludes)) {
    return { matched: true, elapsedMs: 0 };
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    const finish = (
      result:
        | { readonly matched: boolean; readonly timedOut?: boolean; readonly elapsedMs: number }
        | Error,
    ) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result instanceof Error) reject(result);
      else resolve(result);
    };

    const onUpdated = (
      updatedTabId: number,
      _change: chrome.tabs.TabChangeInfo,
      updatedTab: chrome.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId) return;
      if (isTabUrlBlocked(updatedTab)) {
        finish(new Error("Domain is blocked by Ambly extension settings."));
        return;
      }
      if ((updatedTab.url ?? "").includes(urlIncludes)) {
        finish({ matched: true, elapsedMs: Date.now() - startedAt });
      }
    };
    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) finish(new Error("Tab was closed while waiting for URL."));
    };
    const timer = setTimeout(() => {
      finish({ matched: false, timedOut: true, elapsedMs: Date.now() - startedAt });
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
};

const waitForTabLoadState = async (
  tabId: number,
  loadState: "domcontentloaded" | "load" | "networkidle",
  timeoutMs: number,
): Promise<{
  readonly matched: true;
  readonly loadState: "domcontentloaded" | "load" | "networkidle";
  readonly elapsedMs: number;
}> => {
  const startedAt = Date.now();
  const timeoutError = () => new Error(`Timed out waiting for loadState "${loadState}".`);

  const waitUntilDocumentLoad = (
    targetState: "domcontentloaded" | "load",
    budgetMs: number,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      let settled = false;
      let dclChecking = false;
      let probeRetryTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        clearTimeout(timer);
        if (probeRetryTimer !== undefined) clearTimeout(probeRetryTimer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
      };
      const done = (error?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };

      const tryProbe = () => {
        if (settled || targetState !== "domcontentloaded" || dclChecking) return;
        if (probeRetryTimer !== undefined) {
          clearTimeout(probeRetryTimer);
          probeRetryTimer = undefined;
        }
        dclChecking = true;
        void probeDomContentLoaded(tabId, undefined).then((ready) => {
          dclChecking = false;
          if (settled) return;
          if (ready) {
            done();
            return;
          }
          probeRetryTimer = setTimeout(() => {
            probeRetryTimer = undefined;
            tryProbe();
          }, DCL_PROBE_RETRY_MS);
        });
      };

      const onUpdated = (
        updatedTabId: number,
        change: chrome.tabs.TabChangeInfo,
        updatedTab: chrome.tabs.Tab,
      ) => {
        if (updatedTabId !== tabId) return;
        if (isTabUrlBlocked(updatedTab)) {
          done(new Error("Domain is blocked by Ambly extension settings."));
          return;
        }
        if (change.status === "complete" || updatedTab.status === "complete") {
          done();
          return;
        }
        if (targetState === "domcontentloaded") {
          tryProbe();
        }
      };

      const onRemoved = (removedTabId: number) => {
        if (removedTabId === tabId) {
          done(new Error(`Tab was closed while waiting for loadState "${loadState}".`));
        }
      };

      const timer = setTimeout(() => done(timeoutError()), Math.max(1, budgetMs));
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);

      void chrome.tabs
        .get(tabId)
        .then((current) => {
          if (settled) return;
          if (isTabUrlBlocked(current)) {
            done(new Error("Domain is blocked by Ambly extension settings."));
            return;
          }
          if (current.status === "complete") {
            done();
          } else if (targetState === "domcontentloaded") {
            tryProbe();
          }
        })
        .catch(() => done(new Error(`Tab was closed while waiting for loadState "${loadState}".`)));
    });

  if (loadState === "load" || loadState === "domcontentloaded") {
    await waitUntilDocumentLoad(loadState, timeoutMs);
    return { matched: true, loadState, elapsedMs: Date.now() - startedAt };
  }

  await waitUntilDocumentLoad("load", timeoutMs);
  const remainingAfterLoad = timeoutMs - (Date.now() - startedAt);
  if (remainingAfterLoad <= 0) throw timeoutError();

  const attachRes = await ensureDebugger(tabId);
  const remainingAfterAttach = timeoutMs - (Date.now() - startedAt);
  if (remainingAfterAttach <= 0) throw timeoutError();

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let isTabComplete = true;
    const pendingIds = new Set<string>(
      attachRes.ok ? (networkInFlight.get(tabId)?.keys() ?? []) : [],
    );
    let quietTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      clearTimeout(overallTimer);
      if (quietTimer !== undefined) clearTimeout(quietTimer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      const waiters = networkActivityWaiters.get(tabId);
      waiters?.delete(onNetworkEvent);
      if (waiters && waiters.size === 0) networkActivityWaiters.delete(tabId);
    };

    const done = (error?: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };

    const clearQuietTimer = () => {
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer);
        quietTimer = undefined;
      }
    };

    const scheduleQuietTimer = () => {
      clearQuietTimer();
      if (settled || !isTabComplete || pendingIds.size > 0) return;
      quietTimer = setTimeout(() => {
        quietTimer = undefined;
        if (!settled && isTabComplete && pendingIds.size === 0) done();
      }, NETWORK_IDLE_QUIET_MS);
    };

    const onNetworkEvent = (event: {
      readonly kind: "started" | "ended";
      readonly requestId: string;
    }) => {
      if (settled) return;
      if (event.kind === "started") {
        pendingIds.add(event.requestId);
        clearQuietTimer();
      } else {
        pendingIds.delete(event.requestId);
        if (pendingIds.size === 0) scheduleQuietTimer();
      }
    };

    const onUpdated = (
      updatedTabId: number,
      change: chrome.tabs.TabChangeInfo,
      updatedTab: chrome.tabs.Tab,
    ) => {
      if (updatedTabId !== tabId) return;
      if (isTabUrlBlocked(updatedTab)) {
        done(new Error("Domain is blocked by Ambly extension settings."));
        return;
      }
      if (change.status === "loading") {
        isTabComplete = false;
        clearQuietTimer();
      } else if (change.status === "complete") {
        isTabComplete = true;
        scheduleQuietTimer();
      }
    };

    const onRemoved = (removedTabId: number) => {
      if (removedTabId === tabId) {
        done(new Error('Tab was closed while waiting for loadState "networkidle".'));
      }
    };

    const overallTimer = setTimeout(() => done(timeoutError()), Math.max(1, remainingAfterAttach));
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    if (attachRes.ok) {
      let waiters = networkActivityWaiters.get(tabId);
      if (!waiters) {
        waiters = new Set();
        networkActivityWaiters.set(tabId, waiters);
      }
      waiters.add(onNetworkEvent);
    }
    scheduleQuietTimer();
  });

  return { matched: true, loadState, elapsedMs: Date.now() - startedAt };
};

const runWaitForAction = async (tabId: number, params: Record<string, unknown>) => {
  const urlIncludes = typeof params["urlIncludes"] === "string" ? params["urlIncludes"] : undefined;
  const rawLoadState = params["loadState"];
  const loadState =
    rawLoadState === "domcontentloaded" || rawLoadState === "load" || rawLoadState === "networkidle"
      ? rawLoadState
      : undefined;
  if (rawLoadState !== undefined && loadState === undefined) {
    throw new Error(`Unsupported loadState: ${String(rawLoadState)}`);
  }
  const hasDomCondition =
    params["text"] !== undefined ||
    params["textGone"] !== undefined ||
    params["selector"] !== undefined ||
    params["selectorGone"] !== undefined;
  const timeoutMs =
    typeof params["timeoutMs"] === "number" && params["timeoutMs"] > 0
      ? Math.min(60_000, Math.floor(params["timeoutMs"]))
      : 10_000;

  if (urlIncludes === undefined && loadState === undefined) {
    return invokePageAgent(tabId, "waitFor", params, ACTION_INDICATOR_LABELS["waitFor"]);
  }

  const startedAt = Date.now();
  if (urlIncludes !== undefined) {
    const urlWait = await waitForTabUrlIncludes(tabId, urlIncludes, timeoutMs);
    if (!urlWait.matched || (loadState === undefined && !hasDomCondition)) {
      return urlWait;
    }
  }

  if (loadState !== undefined) {
    const remainingForLoad = timeoutMs - (Date.now() - startedAt);
    if (remainingForLoad <= 0) {
      throw new Error(`Timed out waiting for loadState "${loadState}".`);
    }
    await waitForTabLoadState(tabId, loadState, remainingForLoad);
    if (!hasDomCondition) {
      return { matched: true, loadState, elapsedMs: Date.now() - startedAt };
    }
  }

  const remaining = Math.max(200, timeoutMs - (Date.now() - startedAt));
  const domResult = await invokePageAgent(
    tabId,
    "waitFor",
    {
      ...params,
      timeoutMs: remaining,
    },
    ACTION_INDICATOR_LABELS["waitFor"],
  );
  if (isRecord(domResult)) {
    return {
      ...domResult,
      ...(loadState === undefined ? {} : { loadState }),
      elapsedMs: Date.now() - startedAt,
    };
  }
  return domResult;
};

const parseImageDimensions = (
  dataBase64: string,
  mimeType: string,
): { readonly width: number; readonly height: number } => {
  try {
    const prefix = dataBase64.slice(0, 87_384);
    const aligned = prefix.slice(0, prefix.length - (prefix.length % 4));
    const binary = atob(aligned);
    const len = binary.length;
    if (mimeType === "image/png" && len >= 24) {
      const width =
        ((binary.charCodeAt(16) << 24) |
          (binary.charCodeAt(17) << 16) |
          (binary.charCodeAt(18) << 8) |
          binary.charCodeAt(19)) >>>
        0;
      const height =
        ((binary.charCodeAt(20) << 24) |
          (binary.charCodeAt(21) << 16) |
          (binary.charCodeAt(22) << 8) |
          binary.charCodeAt(23)) >>>
        0;
      return { width, height };
    }
    if (
      mimeType === "image/jpeg" &&
      len >= 4 &&
      binary.charCodeAt(0) === 0xff &&
      binary.charCodeAt(1) === 0xd8
    ) {
      let offset = 2;
      while (offset + 9 < len) {
        if (binary.charCodeAt(offset) !== 0xff) break;
        const marker = binary.charCodeAt(offset + 1);
        offset += 2;
        if (marker === 0xd9 || marker === 0xda) break;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
        const segLen = (binary.charCodeAt(offset) << 8) | binary.charCodeAt(offset + 1);
        if (segLen < 2) break;
        if (
          (marker >= 0xc0 && marker <= 0xc3) ||
          (marker >= 0xc5 && marker <= 0xc7) ||
          (marker >= 0xc9 && marker <= 0xcb) ||
          (marker >= 0xcd && marker <= 0xcf)
        ) {
          const height = (binary.charCodeAt(offset + 3) << 8) | binary.charCodeAt(offset + 4);
          const width = (binary.charCodeAt(offset + 5) << 8) | binary.charCodeAt(offset + 6);
          return { width, height };
        }
        offset += segLen;
      }
    }
  } catch {
    // Ignore malformed base64 headers.
  }
  return { width: 0, height: 0 };
};

const roundScale = (value: number): number => Math.round(value * 10_000) / 10_000;

const bytesToBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
};

const base64ToBlob = (dataBase64: string, mimeType: string): Blob => {
  const binary = atob(dataBase64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
};

const downscaleScreenshotIfNeeded = async (
  dataBase64: string,
  mimeType: "image/png" | "image/jpeg" | "image/webp",
  quality: number,
  initialDims: { readonly width: number; readonly height: number },
): Promise<{
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
}> => {
  if (
    typeof createImageBitmap !== "function" ||
    typeof OffscreenCanvas !== "function" ||
    typeof Blob !== "function"
  ) {
    return { dataBase64, width: initialDims.width, height: initialDims.height };
  }
  if (
    initialDims.width > 0 &&
    initialDims.height > 0 &&
    initialDims.width <= MAX_SCREENSHOT_EDGE &&
    initialDims.height <= MAX_SCREENSHOT_EDGE
  ) {
    return { dataBase64, width: initialDims.width, height: initialDims.height };
  }
  let bitmap: ImageBitmap | undefined;
  try {
    const blob = base64ToBlob(dataBase64, mimeType);
    bitmap = await createImageBitmap(blob);
    const { width, height } = bitmap;
    if (width <= MAX_SCREENSHOT_EDGE && height <= MAX_SCREENSHOT_EDGE) {
      return { dataBase64, width, height };
    }
    const factor = MAX_SCREENSHOT_EDGE / Math.max(width, height);
    const targetWidth = Math.max(1, Math.round(width * factor));
    const targetHeight = Math.max(1, Math.round(height * factor));
    const canvas = new OffscreenCanvas(targetWidth, targetHeight);
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      return { dataBase64, width, height };
    }
    ctx.drawImage(bitmap, 0, 0, targetWidth, targetHeight);
    const encoded = await canvas.convertToBlob({
      type: mimeType,
      ...(mimeType === "image/png" ? {} : { quality: Math.min(1, Math.max(0.01, quality / 100)) }),
    });
    const encodedBytes = new Uint8Array(await encoded.arrayBuffer());
    return {
      dataBase64: bytesToBase64(encodedBytes),
      width: targetWidth,
      height: targetHeight,
    };
  } catch {
    return { dataBase64, width: initialDims.width, height: initialDims.height };
  } finally {
    bitmap?.close();
  }
};

const extractClipRect = (
  resolved: unknown,
): { x: number; y: number; width: number; height: number; scale: number } | undefined => {
  const candidate = isRecord(resolved)
    ? isRecord(resolved["rect"])
      ? resolved["rect"]
      : isRecord(resolved["box"])
        ? resolved["box"]
        : resolved
    : undefined;
  if (!candidate) return undefined;
  const x = candidate["x"];
  const y = candidate["y"];
  const width = candidate["width"];
  const height = candidate["height"];
  if (
    typeof x === "number" &&
    typeof y === "number" &&
    typeof width === "number" &&
    typeof height === "number" &&
    width > 0 &&
    height > 0
  ) {
    return { x, y, width, height, scale: 1 };
  }
  return undefined;
};

const runScreenshotAction = async (
  tabId: number,
  params: Record<string, unknown>,
  liveTab: chrome.tabs.Tab,
): Promise<{ readonly result: Record<string, unknown>; readonly cleanup: () => void }> => {
  const format: "png" | "jpeg" | "webp" =
    params["format"] === "png" || params["format"] === "webp" || params["format"] === "jpeg"
      ? params["format"]
      : "jpeg";
  const quality =
    typeof params["quality"] === "number" && Number.isFinite(params["quality"])
      ? Math.min(100, Math.max(1, Math.round(params["quality"])))
      : 80;
  const fullPage = params["fullPage"] === true;
  const annotate = params["annotate"] === true;
  const ref = typeof params["ref"] === "string" ? params["ref"] : undefined;
  const selector = typeof params["selector"] === "string" ? params["selector"] : undefined;
  const explicitClip = extractClipRect(params["clip"]);

  let annotated = false;
  const hadInjectedAgent = injectedTabs.has(tabId);
  const cleanup = () => {
    if (annotated) {
      void invokePageAgent(tabId, "annotate", { show: false }, undefined, true).catch(
        () => undefined,
      );
    }
    if (hadInjectedAgent && !paused) {
      void invokePageAgent(
        tabId,
        "indicator",
        { active: true, label: ACTION_INDICATOR_LABELS["screenshot"], autoHideMs: 4_000 },
        undefined,
        true,
      ).catch(() => undefined);
    }
  };

  try {
    if (hadInjectedAgent) {
      await invokePageAgent(tabId, "indicator", { active: false }, undefined, true).catch(
        () => undefined,
      );
    }

    // Zero-debugger fast path for active tab viewport screenshots.
    if (
      !fullPage &&
      ref === undefined &&
      selector === undefined &&
      !annotate &&
      explicitClip === undefined &&
      format !== "webp" &&
      liveTab.active === true &&
      typeof chrome.tabs.captureVisibleTab === "function"
    ) {
      try {
        const [dataUrl, viewportSize] = await Promise.all([
          chrome.tabs.captureVisibleTab(liveTab.windowId, {
            format: format === "png" ? "png" : "jpeg",
            ...(format === "png" ? {} : { quality }),
          }),
          chrome.scripting
            .executeScript({
              target: { tabId },
              func: () => ({
                cssWidth: window.innerWidth || document.documentElement?.clientWidth || 0,
                cssHeight: window.innerHeight || document.documentElement?.clientHeight || 0,
              }),
            })
            .then((res) => {
              const val = res[0]?.result;
              return isRecord(val) &&
                typeof val["cssWidth"] === "number" &&
                val["cssWidth"] > 0 &&
                typeof val["cssHeight"] === "number" &&
                val["cssHeight"] > 0
                ? {
                    cssWidth: Math.round(val["cssWidth"]),
                    cssHeight: Math.round(val["cssHeight"]),
                  }
                : undefined;
            })
            .catch(() => undefined),
        ]);
        const comma = dataUrl.indexOf(",");
        if (comma !== -1) {
          const rawBase64 = dataUrl.slice(comma + 1);
          const mimeType: "image/png" | "image/jpeg" =
            format === "png" ? "image/png" : "image/jpeg";
          const parsedDims = parseImageDimensions(rawBase64, mimeType);
          const scaled = await downscaleScreenshotIfNeeded(
            rawBase64,
            mimeType,
            quality,
            parsedDims,
          );
          const rawTabW = Reflect.get(liveTab, "width");
          const rawTabH = Reflect.get(liveTab, "height");
          const tabCssWidth = typeof rawTabW === "number" && rawTabW > 0 ? Math.round(rawTabW) : 0;
          const tabCssHeight = typeof rawTabH === "number" && rawTabH > 0 ? Math.round(rawTabH) : 0;
          const cssWidth = viewportSize?.cssWidth || tabCssWidth || scaled.width;
          const cssHeight = viewportSize?.cssHeight || tabCssHeight || scaled.height;
          const scale = cssWidth > 0 && scaled.width > 0 ? roundScale(scaled.width / cssWidth) : 1;
          return {
            result: {
              dataBase64: scaled.dataBase64,
              mimeType,
              width: scaled.width,
              height: scaled.height,
              cssWidth,
              cssHeight,
              scale,
            },
            cleanup,
          };
        }
      } catch {
        // Fall back to CDP captureScreenshot if captureVisibleTab fails (e.g. minimized window).
      }
    }

    if (annotate) {
      await invokePageAgent(tabId, "annotate", {
        show: true,
        ...(isRecord(params["annotateOptions"]) ? params["annotateOptions"] : {}),
      }).catch(() => undefined);
      annotated = true;
    }

    let resolvedClip:
      | { x: number; y: number; width: number; height: number; scale: number }
      | undefined;
    if (!explicitClip && (ref !== undefined || selector !== undefined)) {
      const [resolved, attachRes] = await Promise.all([
        invokePageAgent(tabId, "resolveRef", {
          ...(ref === undefined ? {} : { ref }),
          ...(selector === undefined ? {} : { selector }),
        }),
        ensureDebugger(tabId),
      ]);
      if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
      resolvedClip = extractClipRect(resolved);
      if (!resolvedClip) {
        throw new Error("Could not resolve bounding box for screenshot target.");
      }
    } else {
      const attachRes = await ensureDebugger(tabId);
      if (!attachRes.ok) throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
    }

    const metrics = (await chrome.debugger
      .sendCommand({ tabId }, "Page.getLayoutMetrics")
      .catch(() => undefined)) as
      | {
          cssLayoutViewport?: { clientWidth?: number; clientHeight?: number };
          cssVisualViewport?: { pageX?: number; pageY?: number };
          cssContentSize?: { width?: number; height?: number };
        }
      | undefined;

    const pageX = metrics?.cssVisualViewport?.pageX ?? 0;
    const pageY = metrics?.cssVisualViewport?.pageY ?? 0;

    let captureClip:
      | { x: number; y: number; width: number; height: number; scale: number }
      | undefined;
    if (explicitClip) {
      captureClip = fullPage
        ? { ...explicitClip }
        : { ...explicitClip, x: explicitClip.x + pageX, y: explicitClip.y + pageY };
    } else if (resolvedClip) {
      // resolveRef returns viewport-relative rect; CDP clip expects document coordinates.
      captureClip = {
        ...resolvedClip,
        x: resolvedClip.x + pageX,
        y: resolvedClip.y + pageY,
      };
    } else if (fullPage && metrics?.cssContentSize) {
      const w = metrics.cssContentSize.width ?? 0;
      const h = metrics.cssContentSize.height ?? 0;
      if (w > 0 && h > 0) {
        captureClip = { x: 0, y: 0, width: w, height: h, scale: 1 };
      }
    } else if (metrics?.cssLayoutViewport) {
      const w = metrics.cssLayoutViewport.clientWidth ?? 0;
      const h = metrics.cssLayoutViewport.clientHeight ?? 0;
      if (w > 0 && h > 0) {
        captureClip = {
          x: pageX,
          y: pageY,
          width: w,
          height: h,
          scale: 1,
        };
      }
    }

    let expectedWidth = 0;
    let expectedHeight = 0;
    let clipScale = 1;
    if (captureClip) {
      const maxEdge = Math.max(captureClip.width, captureClip.height);
      clipScale = maxEdge > MAX_SCREENSHOT_EDGE ? MAX_SCREENSHOT_EDGE / maxEdge : 1;
      captureClip = { ...captureClip, scale: clipScale };
      expectedWidth = Math.round(captureClip.width * clipScale);
      expectedHeight = Math.round(captureClip.height * clipScale);
    }

    const captureParams: Record<string, unknown> = {
      format,
      fromSurface: true,
    };
    if (format === "jpeg" || format === "webp") {
      captureParams["quality"] = quality;
    }
    if (fullPage) {
      captureParams["captureBeyondViewport"] = true;
    }
    if (captureClip) {
      captureParams["clip"] = captureClip;
    }

    const capture = (await chrome.debugger.sendCommand(
      { tabId },
      "Page.captureScreenshot",
      captureParams,
    )) as { data?: string } | undefined;
    touchDebuggerActivity(tabId);
    if (!capture || typeof capture.data !== "string") {
      throw new Error("Page.captureScreenshot returned no image data.");
    }

    const mimeType: "image/png" | "image/jpeg" | "image/webp" =
      format === "png" ? "image/png" : format === "webp" ? "image/webp" : "image/jpeg";
    const parsedDims = parseImageDimensions(capture.data, mimeType);
    const scaled = await downscaleScreenshotIfNeeded(capture.data, mimeType, quality, {
      width: parsedDims.width > 0 ? parsedDims.width : expectedWidth,
      height: parsedDims.height > 0 ? parsedDims.height : expectedHeight,
    });
    const finalWidth = scaled.width > 0 ? scaled.width : expectedWidth;
    const finalHeight = scaled.height > 0 ? scaled.height : expectedHeight;
    const cssWidth = captureClip
      ? Math.round(captureClip.width)
      : Math.round(metrics?.cssLayoutViewport?.clientWidth ?? finalWidth);
    const cssHeight = captureClip
      ? Math.round(captureClip.height)
      : Math.round(metrics?.cssLayoutViewport?.clientHeight ?? finalHeight);
    const scale =
      cssWidth > 0 && finalWidth > 0 ? roundScale(finalWidth / cssWidth) : roundScale(clipScale);

    return {
      result: {
        dataBase64: scaled.dataBase64,
        mimeType,
        width: finalWidth,
        height: finalHeight,
        cssWidth,
        cssHeight,
        scale,
      },
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
};

const runGetBuffersAction = async (tabId: number, params: Record<string, unknown>) => {
  const attachRes = await ensureDebugger(tabId);
  const attached = attachRes.ok;
  const rawKind = params["kind"] ?? params["buffer"];
  const kind = rawKind === "network" ? "network" : rawKind === "console" ? "console" : "both";
  const limit =
    typeof params["limit"] === "number" && params["limit"] > 0
      ? Math.min(params["limit"], MAX_BUFFER_ENTRIES)
      : 100;
  const levelFilter =
    typeof params["level"] === "string" ? params["level"].toLowerCase() : undefined;
  const textFilter =
    typeof params["urlContains"] === "string"
      ? params["urlContains"].toLowerCase()
      : typeof params["filter"] === "string"
        ? params["filter"].toLowerCase()
        : undefined;
  const failedOnly = params["failedOnly"] === true;
  const clear = params["clear"] === true;

  const consoleEntries = (consoleBuffers.get(tabId) ?? [])
    .filter((entry) => {
      if (levelFilter && entry.level.toLowerCase() !== levelFilter) return false;
      if (
        textFilter &&
        !entry.text.toLowerCase().includes(textFilter) &&
        !(entry.url?.toLowerCase().includes(textFilter) ?? false)
      ) {
        return false;
      }
      return true;
    })
    .slice(-limit);

  const includeHeaders = params["includeHeaders"] !== false;
  // Headers and URLs are already redacted once on ingest in captureDebuggerEvent.
  const rawNetworkEntries = (networkBuffers.get(tabId) ?? [])
    .filter((entry) => {
      if (failedOnly && !entry.failed && (entry.status === undefined || entry.status < 400)) {
        return false;
      }
      if (
        textFilter &&
        !entry.url.toLowerCase().includes(textFilter) &&
        !entry.method.toLowerCase().includes(textFilter)
      ) {
        return false;
      }
      return true;
    })
    .slice(-limit);
  const networkEntries = includeHeaders
    ? rawNetworkEntries
    : rawNetworkEntries.map(({ requestHeaders: _req, responseHeaders: _res, ...rest }) => rest);

  if (clear) {
    if (kind === "console" || kind === "both") consoleBuffers.set(tabId, []);
    if (kind === "network" || kind === "both") networkBuffers.set(tabId, []);
  }

  if (kind === "console") {
    return { attached, kind: "console", entries: consoleEntries, console: consoleEntries };
  }
  if (kind === "network") {
    return { attached, kind: "network", entries: networkEntries, network: networkEntries };
  }
  return { attached, console: consoleEntries, network: networkEntries };
};

const runHandleDialogAction = async (tabId: number, params: Record<string, unknown>) => {
  const accept = typeof params["accept"] === "boolean" ? params["accept"] : undefined;
  if (accept === undefined) {
    const current = openDialogs.get(tabId);
    return {
      open: current !== undefined,
      ...(current === undefined ? {} : { dialog: current }),
    };
  }
  const attachRes = await ensureDebugger(tabId);
  if (!attachRes.ok) {
    throw new Error(attachRes.error ?? "Could not attach debugger to handle JavaScript dialog.");
  }
  const promptText = typeof params["promptText"] === "string" ? params["promptText"] : undefined;
  const previous = openDialogs.get(tabId);
  await chrome.debugger.sendCommand({ tabId }, "Page.handleJavaScriptDialog", {
    accept,
    ...(promptText === undefined ? {} : { promptText }),
  });
  if (openDialogs.delete(tabId)) {
    const known = shared.get(tabId);
    if (known?.dialog !== undefined) {
      const { dialog: _removed, ...rest } = known;
      shared.set(tabId, rest);
      if (!paused) send?.({ type: "tabUpdated", tab: rest });
    }
  }
  touchDebuggerActivity(tabId);
  return {
    handled: true,
    accept,
    ...(previous === undefined ? {} : { dialog: previous }),
  };
};

const resolveActionTabId = (
  explicitTabId: number | undefined,
  params: Record<string, unknown>,
): number | undefined => {
  if (explicitTabId !== undefined) return explicitTabId;
  if (typeof params["tabId"] === "number" && Number.isFinite(params["tabId"])) {
    return params["tabId"];
  }
  for (const tab of shared.values()) {
    if (tab.active) return tab.tabId;
  }
  return shared.keys().next().value;
};

const runAction = async ({ id, tabId: rawTabId, action, params = {} }: ActionCommand) => {
  const link = send;
  if (paused) {
    return link?.({
      type: "actionResult",
      id,
      error: { code: -32000, message: "Ambly browser automation is paused." },
    });
  }

  const tabId = resolveActionTabId(rawTabId, params);
  if (tabId === undefined) {
    return link?.({
      type: "actionResult",
      id,
      error: { code: -32000, message: "No shared tab available." },
    });
  }

  if (action !== "handleDialog") {
    const openDialog = openDialogs.get(tabId);
    if (openDialog) {
      return link?.({
        type: "actionResult",
        id,
        error: { code: -32000, message: formatOpenDialogError(openDialog) },
      });
    }
  }

  await releasing.get(tabId);
  const verified = await verifyLiveSharedTab(tabId);
  if (!verified.ok) {
    return link?.({
      type: "actionResult",
      id,
      error: { code: -32000, message: verified.message },
    });
  }

  const execute = async (): Promise<{
    readonly result: unknown;
    readonly afterSend?: () => void;
  }> => {
    if (attachedDebuggers.has(tabId)) touchDebuggerActivity(tabId);
    if (PAGE_AGENT_ACTIONS.has(action)) {
      const value = await invokePageAgent(tabId, action, params, ACTION_INDICATOR_LABELS[action]);
      return { result: value };
    }

    switch (action) {
      case "click":
        return { result: await runClickAction(tabId, params) };
      case "hover":
        return { result: await runHoverAction(tabId, params) };
      case "pressKey":
        return { result: await runPressKeyAction(tabId, params) };
      case "drag":
        return { result: await runDragAction(tabId, params) };
      case "cdpFill":
        return { result: await runCdpFillAction(tabId, params) };
      case "scroll":
        return { result: await runScrollAction(tabId, params) };
      case "evaluate":
        return { result: await runEvaluateAction(tabId, params) };
      case "waitFor":
        return { result: await runWaitForAction(tabId, params) };
      case "navigate":
        return { result: await runNavigateAction(tabId, params, verified.liveTab) };
      case "duplicateTab":
        return { result: await runDuplicateTabAction(tabId, params, verified.liveTab) };
      case "screenshot": {
        const shot = await runScreenshotAction(tabId, params, verified.liveTab);
        return { result: shot.result, afterSend: shot.cleanup };
      }
      case "ensureDebugger": {
        const attachRes = await ensureDebugger(tabId);
        if (!attachRes.ok) {
          throw new Error(attachRes.error ?? DEBUGGER_ATTACH_ERROR);
        }
        return { result: { attached: true } };
      }
      case "getBuffers":
        return { result: await runGetBuffersAction(tabId, params) };
      case "handleDialog":
        return { result: await runHandleDialogAction(tabId, params) };
      default:
        throw new Error(`Unsupported action: ${action}`);
    }
  };

  try {
    const outcome = TAB_LOCKED_ACTIONS.has(action)
      ? await withTabLock(tabId, execute)
      : await execute();
    if (attachedDebuggers.has(tabId)) touchDebuggerActivity(tabId);
    recordActivity(action, true, tabId);
    link?.({ type: "actionResult", id, result: outcome.result ?? {} });
    outcome.afterSend?.();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    recordActivity(action, false, tabId, message);
    link?.({ type: "actionResult", id, error: { code: -32000, message } });
  }
};

const receive = (message: ServerToExtension) => {
  switch (message.type) {
    case "cdp":
      return void runCdp(message);
    case "action":
      return void runAction(message);
    case "createTab":
      return serial(() => createTab(message.requestId, message.url, message.active ?? false));
    case "createTabs":
      return void createTabs(
        message.requestId,
        message.urls,
        message.active ?? false,
        message.waitUntil ?? "none",
        message.timeoutMs,
      );
    case "closeTab":
      return serial(() => closeTab(message.requestId, message.tabId));
    case "closeTabs":
      return serial(() => closeTabs(message.requestId, message.tabIds));
    case "unshareTab":
      return serial(() => unshareTab(message.requestId, message.tabId));
    case "activateTab":
      return serial(() =>
        activateTab(message.requestId, message.tabId, message.focusWindow ?? false),
      );
    case "setPaused":
      return void setPaused(message.paused);
    case "releaseTab":
      return releaseTab(message.tabId);
    case "setTabWatching":
      return void setTabWatching(message.tabId, message.watching);
    case "reloadExtension":
      chrome.runtime.reload();
      return;
    case "serverState":
    case "pong":
    case "challenge":
    case "serverProof":
      return;
  }
};

const connection = createConnection({
  opened: (next) => {
    send = next;
    serial(async () => {
      await reconcile(false);
      if (send !== next) return;
      next({ type: "tabs", tabs: paused ? [] : Array.from(shared.values()), paused });
      publish();
    });
  },
  message: receive,
  closed: () => {
    send = undefined;
    clearScheduledReconcile();
    serial(async () => {
      const toDetach = Array.from(attachedDebuggers);
      shared.clear();
      failedAt.clear();
      watchingTabs.clear();
      blockedChildSessions.clear();
      injectedTabs.clear();
      consoleBuffers.clear();
      networkBuffers.clear();
      networkInFlight.clear();
      networkActivityWaiters.clear();
      openDialogs.clear();
      dialogOpenedWaiters.clear();
      for (const timer of idleDetachTimers.values()) clearTimeout(timer);
      idleDetachTimers.clear();
      lastDebuggerActivity.clear();
      await Promise.all(toDetach.map(safeDetach));
      publish();
    });
  },
  status: (next) => {
    status = next;
    publish();
  },
  updateAvailable: (available) => {
    if (updateAvailable === available) return;
    updateAvailable = available;
    publish();
  },
});

const formatConsoleArg = (arg: unknown): string => {
  if (!isRecord(arg)) return String(arg);
  if (arg["value"] !== undefined) return String(arg["value"]);
  if (typeof arg["description"] === "string") return arg["description"];
  if (typeof arg["type"] === "string") return `[${arg["type"]}]`;
  return "";
};

const captureDebuggerEvent = (tabId: number, method: string, params: unknown) => {
  if (!isRecord(params)) return;

  switch (method) {
    case "Runtime.consoleAPICalled": {
      const args = Array.isArray(params["args"]) ? params["args"] : [];
      const text = truncateText(args.map(formatConsoleArg).join(" "), MAX_CONSOLE_TEXT_CHARS);
      const stackTrace = isRecord(params["stackTrace"]) ? params["stackTrace"] : undefined;
      const frames = Array.isArray(stackTrace?.["callFrames"]) ? stackTrace["callFrames"] : [];
      const topFrame = isRecord(frames[0]) ? frames[0] : undefined;
      const rawUrl = typeof topFrame?.["url"] === "string" ? topFrame["url"] : undefined;
      const url =
        rawUrl === undefined
          ? undefined
          : truncateText(redactSensitiveUrl(rawUrl), MAX_NETWORK_URL_CHARS);
      const lineNumber =
        typeof topFrame?.["lineNumber"] === "number" ? topFrame["lineNumber"] : undefined;
      pushRing(consoleBuffers, tabId, {
        ts: Date.now(),
        level: typeof params["type"] === "string" ? params["type"] : "log",
        text,
        ...(url === undefined ? {} : { url }),
        ...(lineNumber === undefined ? {} : { lineNumber }),
      });
      return;
    }
    case "Runtime.exceptionThrown": {
      const details = isRecord(params["exceptionDetails"]) ? params["exceptionDetails"] : undefined;
      const exception = isRecord(details?.["exception"]) ? details["exception"] : undefined;
      const description =
        typeof exception?.["description"] === "string"
          ? exception["description"]
          : typeof details?.["text"] === "string"
            ? details["text"]
            : "Uncaught exception";
      const rawUrl = typeof details?.["url"] === "string" ? details["url"] : undefined;
      const url =
        rawUrl === undefined
          ? undefined
          : truncateText(redactSensitiveUrl(rawUrl), MAX_NETWORK_URL_CHARS);
      const lineNumber =
        typeof details?.["lineNumber"] === "number" ? details["lineNumber"] : undefined;
      pushRing(consoleBuffers, tabId, {
        ts: Date.now(),
        level: "error",
        text: truncateText(description, MAX_CONSOLE_TEXT_CHARS),
        ...(url === undefined ? {} : { url }),
        ...(lineNumber === undefined ? {} : { lineNumber }),
      });
      return;
    }
    case "Network.requestWillBeSent": {
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : undefined;
      const request = isRecord(params["request"]) ? params["request"] : undefined;
      const rawUrl = typeof request?.["url"] === "string" ? request["url"] : undefined;
      if (!requestId || !rawUrl) return;
      const url = truncateText(redactSensitiveUrl(rawUrl), MAX_NETWORK_URL_CHARS);
      const rawHeaders = isRecord(request?.["headers"]) ? request["headers"] : undefined;
      const resourceType = typeof params["type"] === "string" ? params["type"] : undefined;
      const entry: NetworkBufferEntry = {
        requestId,
        ts: Date.now(),
        url,
        method: typeof request?.["method"] === "string" ? request["method"] : "GET",
        ...(resourceType === undefined ? {} : { resourceType }),
        ...(rawHeaders === undefined ? {} : { requestHeaders: redactSensitiveHeaders(rawHeaders) }),
      };
      pushRing(networkBuffers, tabId, entry);
      let inFlight = networkInFlight.get(tabId);
      if (!inFlight) {
        inFlight = new Map();
        networkInFlight.set(tabId, inFlight);
      }
      inFlight.set(requestId, entry);
      if (inFlight.size > MAX_BUFFER_ENTRIES * 2) {
        const oldest = inFlight.keys().next().value;
        if (oldest !== undefined) inFlight.delete(oldest);
      }
      const startWaiters = networkActivityWaiters.get(tabId);
      if (startWaiters) {
        for (const notify of startWaiters) notify({ kind: "started", requestId });
      }
      return;
    }
    case "Network.responseReceived": {
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : undefined;
      const response = isRecord(params["response"]) ? params["response"] : undefined;
      if (!requestId || !response) return;
      const entry = networkInFlight.get(tabId)?.get(requestId);
      if (!entry) return;
      if (typeof response["status"] === "number") entry.status = response["status"];
      if (typeof response["statusText"] === "string") entry.statusText = response["statusText"];
      if (typeof response["mimeType"] === "string") entry.mimeType = response["mimeType"];
      if (isRecord(response["headers"])) {
        entry.responseHeaders = redactSensitiveHeaders(response["headers"]);
      }
      return;
    }
    case "Network.loadingFinished": {
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : undefined;
      if (!requestId) return;
      const inFlight = networkInFlight.get(tabId);
      const entry = inFlight?.get(requestId);
      if (entry) {
        entry.finished = true;
        if (typeof params["encodedDataLength"] === "number") {
          entry.encodedDataLength = params["encodedDataLength"];
        }
        inFlight?.delete(requestId);
      }
      const finishWaiters = networkActivityWaiters.get(tabId);
      if (finishWaiters) {
        for (const notify of finishWaiters) notify({ kind: "ended", requestId });
      }
      return;
    }
    case "Network.loadingFailed": {
      const requestId = typeof params["requestId"] === "string" ? params["requestId"] : undefined;
      if (!requestId) return;
      const inFlight = networkInFlight.get(tabId);
      const entry = inFlight?.get(requestId);
      if (entry) {
        entry.failed = true;
        if (typeof params["errorText"] === "string") entry.errorText = params["errorText"];
        inFlight?.delete(requestId);
      }
      const failWaiters = networkActivityWaiters.get(tabId);
      if (failWaiters) {
        for (const notify of failWaiters) notify({ kind: "ended", requestId });
      }
      return;
    }
    case "Page.javascriptDialogOpening": {
      const type = typeof params["type"] === "string" ? params["type"] : "alert";
      const message = truncateText(
        typeof params["message"] === "string" ? params["message"] : "",
        MAX_DIALOG_TEXT_CHARS,
      );
      const rawDefaultPrompt =
        typeof params["defaultPrompt"] === "string" ? params["defaultPrompt"] : undefined;
      const defaultPrompt =
        rawDefaultPrompt === undefined
          ? undefined
          : truncateText(rawDefaultPrompt, MAX_DIALOG_TEXT_CHARS);
      const dialogState: OpenDialogState = {
        type,
        message,
        ...(defaultPrompt === undefined ? {} : { defaultPrompt }),
      };
      openDialogs.set(tabId, dialogState);
      const waiters = dialogOpenedWaiters.get(tabId);
      if (waiters) {
        dialogOpenedWaiters.delete(tabId);
        for (const notify of waiters) notify(dialogState);
      }
      const known = shared.get(tabId);
      if (known) {
        const updated: BrowserExtensionTab = { ...known, dialog: { type, message } };
        shared.set(tabId, updated);
        if (!paused) send?.({ type: "tabUpdated", tab: updated });
      }
      return;
    }
    case "Page.javascriptDialogClosed": {
      if (!openDialogs.delete(tabId)) return;
      const known = shared.get(tabId);
      if (known?.dialog !== undefined) {
        const { dialog: _removed, ...rest } = known;
        shared.set(tabId, rest);
        if (!paused) send?.({ type: "tabUpdated", tab: rest });
      }
      if (attachedDebuggers.has(tabId)) touchDebuggerActivity(tabId);
      return;
    }
  }
};

const toggleTabInAmblyGroup = async (tab: chrome.tabs.Tab | undefined) => {
  await loadPersistedState();
  let target = tab;
  if (!target) {
    const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    target = activeTabs[0];
  }
  if (!target || target.id === undefined) return;
  const tabId = target.id;
  const groups = await chrome.tabGroups.query({ windowId: target.windowId });
  const amblyGroup = groups.find((candidate) => candidate.title === AMBLY_GROUP_TITLE);
  if (amblyGroup && target.groupId === amblyGroup.id) {
    await chrome.tabs.ungroup(tabId).catch(() => undefined);
  } else {
    const url = target.url || target.pendingUrl || "";
    if (!isAttachable(url) || isDomainBlocked(url, blockedDomains)) return;
    await ensureTabInAmblyGroup(tabId, target.windowId);
  }
  scheduleReconcile();
};

const shareActiveTab = async () => {
  await loadPersistedState();
  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const target = activeTabs[0];
  if (!target || target.id === undefined) return { ok: false, error: "No active tab." };
  const url = target.url || target.pendingUrl || "";
  if (!isAttachable(url) || isDomainBlocked(url, blockedDomains)) {
    return {
      ok: false,
      reason: "unattachable",
      error: isDomainBlocked(url, blockedDomains)
        ? "Domain is blocked by Ambly extension settings."
        : "This page cannot be shared with Ambly.",
    };
  }
  await ensureTabInAmblyGroup(target.id, target.windowId);
  scheduleReconcile();
  return { ok: true, tabId: target.id };
};

const handleRuntimeMessage = async (
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<unknown> => {
  if (!isRecord(message) || typeof message["type"] !== "string") return undefined;
  const type = message["type"];

  if (sender.id !== chrome.runtime.id) {
    return { ok: false, error: "Unauthorized sender." };
  }

  await loadPersistedState();

  const fromContentScript = sender.tab !== undefined;
  // Content scripts (pageAgent pill Stop button) may only request pause on a shared tab.
  if (fromContentScript) {
    if (type === "ambly:pause" && sender.tab?.id !== undefined && shared.has(sender.tab.id)) {
      await setPaused(true);
      return { ok: true, paused };
    }
    return { ok: false, error: "Unauthorized sender." };
  }

  const popupPrefix = chrome.runtime.getURL("popup.html");
  if (sender.url !== undefined && !sender.url.startsWith(popupPrefix)) {
    return { ok: false, error: "Unauthorized sender." };
  }

  switch (type) {
    case "ambly:getState": {
      const [activeTabs, allTabs, allGroups] = await Promise.all([
        chrome.tabs.query({ active: true, lastFocusedWindow: true }),
        shared.size === 0 ? chrome.tabs.query({}) : Promise.resolve(undefined),
        shared.size === 0 ? chrome.tabGroups.query({}) : Promise.resolve(undefined),
      ]);
      if (allGroups) {
        amblyGroupIds.clear();
        for (const group of allGroups) {
          if (group.title === AMBLY_GROUP_TITLE) amblyGroupIds.add(group.id);
        }
      }
      let tabsList = Array.from(shared.values());
      if (tabsList.length === 0 && allTabs && allGroups) {
        const wanted = sharedTabIds(allTabs, allGroups);
        tabsList = allTabs
          .filter((t) => {
            if (t.id === undefined || !wanted.has(t.id)) return false;
            const url = t.url || t.pendingUrl || "";
            return isAttachable(url) && !isTabUrlBlocked(t);
          })
          .map((t) => tabInfo(t.id!, t));
      }
      const activeTab = activeTabs[0];
      const activeTabId = activeTab?.id;
      const activeUrl = activeTab?.url || activeTab?.pendingUrl || "";
      const activeUrlIsAttachable = activeTab !== undefined && isAttachable(activeUrl);
      const activeUrlIsBlocked =
        activeTab !== undefined &&
        (isTabUrlBlocked(activeTab) || isDomainBlocked(activeUrl, blockedDomains));
      const activeTabAttachable = activeUrlIsAttachable && !activeUrlIsBlocked;
      const activeTabBlockReason: "internal" | "blocked" | null =
        activeTab === undefined
          ? null
          : !activeUrlIsAttachable
            ? "internal"
            : activeUrlIsBlocked
              ? "blocked"
              : null;
      const activeTabShared =
        activeTabId !== undefined &&
        activeTabAttachable &&
        (shared.has(activeTabId) ||
          (activeTab !== undefined && amblyGroupIds.has(activeTab.groupId)));
      return {
        status,
        paused,
        updateAvailable,
        tabs: tabsList,
        activityLog,
        blockedDomains,
        activeTabId,
        activeTabShared,
        activeTabAttachable,
        activeTabBlockReason,
        version: chrome.runtime.getManifest().version,
      };
    }
    case "ambly:togglePause":
      await setPaused(!paused);
      return { ok: true, paused };
    case "ambly:pause": {
      const next = typeof message["paused"] === "boolean" ? message["paused"] : true;
      await setPaused(next);
      return { ok: true, paused };
    }
    case "ambly:shareActiveTab":
      return shareActiveTab();
    case "ambly:unshareTab": {
      const tabId = message["tabId"];
      if (typeof tabId !== "number") return { ok: false, error: "Invalid tabId." };
      await chrome.tabs.ungroup(tabId).catch(() => undefined);
      unshare(tabId);
      cleanupTabState(tabId);
      await safeDetach(tabId);
      publish();
      return { ok: true };
    }
    case "ambly:closeTab": {
      const tabId = message["tabId"];
      if (typeof tabId !== "number") return { ok: false, error: "Invalid tabId." };
      await chrome.tabs.remove(tabId).catch(() => undefined);
      unshare(tabId);
      cleanupTabState(tabId);
      publish();
      return { ok: true };
    }
    case "ambly:focusTab": {
      const tabId = message["tabId"];
      if (typeof tabId !== "number") return { ok: false, error: "Invalid tabId." };
      const tab = await chrome.tabs.update(tabId, { active: true });
      if (tab) await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true };
    }
    case "ambly:newTab": {
      const rawUrl = typeof message["url"] === "string" ? message["url"].trim() : "";
      const url =
        rawUrl.length > 0 &&
        isAllowedNavigationUrl(rawUrl) &&
        !isDomainBlocked(rawUrl, blockedDomains)
          ? rawUrl
          : "about:blank";
      const created = await createTabInBestWindow(url, true);
      if (created.id === undefined) return { ok: false, error: "Failed to create tab." };
      const groupId = await ensureTabInAmblyGroup(created.id, created.windowId);
      const latest = await chrome.tabs.get(created.id).catch(() => ({ ...created, groupId }));
      const info = tabInfo(created.id, { ...latest, groupId }, url);
      if (send) {
        shared.set(created.id, info);
        if (!paused) send({ type: "tabAdded", tab: info });
        publish();
      }
      return { ok: true, tab: info };
    }
    case "ambly:setBlockedDomains": {
      blockedDomains = normalizeDomainList(message["domains"]);
      await chrome.storage.local.set({ blockedDomains });
      enforceBlockedDomainsOnShared();
      return { ok: true, blockedDomains };
    }
    case "ambly:reconnect": {
      void connection.connect(true);
      return { ok: true };
    }
    case "ambly:reloadExtension": {
      chrome.runtime.reload();
      return { ok: true };
    }
    default:
      return undefined;
  }
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!isRecord(message) || typeof message["type"] !== "string") return undefined;
  if (!message["type"].startsWith("ambly:")) return undefined;
  void handleRuntimeMessage(message, sender).then(
    (result) => sendResponse(result),
    (error: unknown) =>
      sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  );
  return true;
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.groupId !== -1 && amblyGroupIds.has(tab.groupId)) {
    scheduleReconcile();
  }
});

chrome.tabs.onReplaced.addListener((_addedTabId, removedTabId) => {
  const wasShared = shared.has(removedTabId);
  cleanupTabState(removedTabId);
  if (wasShared) {
    unshare(removedTabId);
    scheduleReconcile();
  }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  let changed = false;
  for (const [id, existing] of shared) {
    if (existing.windowId !== windowId) continue;
    const shouldBeActive = id === tabId;
    if (existing.active !== shouldBeActive) {
      const updated = { ...existing, active: shouldBeActive };
      shared.set(id, updated);
      if (!paused) send?.({ type: "tabUpdated", tab: updated });
      changed = true;
    }
  }
  if (changed) publish();
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (
    change.status === "loading" ||
    change.status === "complete" ||
    change.discarded === false ||
    change.url !== undefined
  ) {
    failedAt.delete(tabId);
  }
  if (change.status === "loading" || change.url !== undefined || change.discarded === true) {
    injectedTabs.delete(tabId);
  }

  const isKnown = shared.has(tabId);
  const inAmblyGroup = amblyGroupIds.has(tab.groupId);
  if (!isKnown && !inAmblyGroup && change.groupId === undefined) return;

  if (change.groupId !== undefined) {
    scheduleReconcile();
    return;
  }

  if (isKnown) {
    const blockedNow =
      isTabUrlBlocked(tab) ||
      (typeof change.url === "string" && isDomainBlocked(change.url, blockedDomains));
    const unattachableNow =
      (typeof tab.url === "string" && tab.url.length > 0 && !isAttachable(tab.url)) ||
      (typeof change.url === "string" && change.url.length > 0 && !isAttachable(change.url));
    if (blockedNow || unattachableNow) {
      unshare(tabId);
      cleanupTabState(tabId);
      void safeDetach(tabId);
      publish();
      return;
    }
    const metaChanged =
      change.url !== undefined ||
      change.title !== undefined ||
      change.status !== undefined ||
      change.pinned !== undefined ||
      change.audible !== undefined ||
      change.mutedInfo !== undefined;
    if (metaChanged) {
      const next = tabInfo(tabId, tab);
      const known = shared.get(tabId);
      if (known && !sameTab(known, next)) {
        shared.set(tabId, next);
        if (!paused) send?.({ type: "tabUpdated", tab: next });
        publish();
      }
    }
    return;
  }

  // Tab is in an Ambly group but wasn't attachable before (e.g. chrome://newtab/); check if ready.
  const effectiveUrl = tab.url && tab.url.length > 0 ? tab.url : (tab.pendingUrl ?? "");
  if (isAttachable(effectiveUrl) && !isTabUrlBlocked(tab)) scheduleReconcile();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const wasShared = shared.has(tabId);
  cleanupTabState(tabId);
  if (wasShared) {
    unshare(tabId);
    publish();
  }
});

chrome.tabs.onAttached.addListener((tabId) => {
  if (shared.has(tabId)) scheduleReconcile();
});

chrome.tabGroups.onCreated.addListener((group) => {
  if (group.title === AMBLY_GROUP_TITLE) {
    amblyGroupIds.add(group.id);
    scheduleReconcile();
  }
});

chrome.tabGroups.onUpdated.addListener((group) => {
  const wasAmbly = amblyGroupIds.has(group.id);
  const isAmbly = group.title === AMBLY_GROUP_TITLE;
  if (wasAmbly === isAmbly) return;
  if (isAmbly) amblyGroupIds.add(group.id);
  else amblyGroupIds.delete(group.id);
  scheduleReconcile();
});

chrome.tabGroups.onRemoved.addListener((group) => {
  if (amblyGroupIds.delete(group.id)) scheduleReconcile();
});

const sanitizeForwardedCdpEventParams = (method: string, params: unknown): unknown => {
  if (!isRecord(params)) return params;
  if (method === "Network.requestWillBeSent") {
    const next: Record<string, unknown> = { ...params };
    if (typeof next["documentURL"] === "string") {
      next["documentURL"] = redactSensitiveUrl(next["documentURL"]);
    }
    if (isRecord(next["request"])) {
      const req: Record<string, unknown> = { ...next["request"] };
      if (typeof req["url"] === "string") req["url"] = redactSensitiveUrl(req["url"]);
      if (isRecord(req["headers"])) req["headers"] = redactSensitiveHeaders(req["headers"]);
      next["request"] = req;
    }
    if (isRecord(next["redirectResponse"])) {
      const redir: Record<string, unknown> = { ...next["redirectResponse"] };
      if (typeof redir["url"] === "string") redir["url"] = redactSensitiveUrl(redir["url"]);
      if (isRecord(redir["headers"])) redir["headers"] = redactSensitiveHeaders(redir["headers"]);
      next["redirectResponse"] = redir;
    }
    return next;
  }
  if (method === "Network.responseReceived") {
    const next: Record<string, unknown> = { ...params };
    if (isRecord(next["response"])) {
      const resp: Record<string, unknown> = { ...next["response"] };
      if (typeof resp["url"] === "string") resp["url"] = redactSensitiveUrl(resp["url"]);
      if (isRecord(resp["headers"])) resp["headers"] = redactSensitiveHeaders(resp["headers"]);
      next["response"] = resp;
    }
    return next;
  }
  return params;
};

const detachBlockedChildSession = (tabId: number, sessionId: string) => {
  let sessions = blockedChildSessions.get(tabId);
  if (!sessions) {
    sessions = new Set();
    blockedChildSessions.set(tabId, sessions);
  }
  sessions.add(sessionId);
  void chrome.debugger
    .sendCommand({ tabId }, "Target.detachFromTarget", { sessionId })
    .catch(() => undefined);
};

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (paused) return;
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const tab = shared.get(tabId);
  if (!tab || isDomainBlocked(tab.url, blockedDomains)) return;

  if (method === "Target.detachedFromTarget" && isRecord(params)) {
    const detachedId = typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
    if (detachedId) blockedChildSessions.get(tabId)?.delete(detachedId);
  }
  if (method === "Target.attachedToTarget" && isRecord(params) && isRecord(params["targetInfo"])) {
    const childUrl =
      typeof params["targetInfo"]["url"] === "string" ? params["targetInfo"]["url"] : "";
    if (childUrl && isDomainBlocked(childUrl, blockedDomains)) {
      const childSessionId =
        typeof params["sessionId"] === "string" ? params["sessionId"] : undefined;
      if (childSessionId) detachBlockedChildSession(tabId, childSessionId);
      return;
    }
  }
  if (source.sessionId !== undefined) {
    if (blockedChildSessions.get(tabId)?.has(source.sessionId)) return;
    if (method === "Page.frameNavigated" && isRecord(params) && isRecord(params["frame"])) {
      const frameUrl = typeof params["frame"]["url"] === "string" ? params["frame"]["url"] : "";
      if (frameUrl && isDomainBlocked(frameUrl, blockedDomains)) {
        detachBlockedChildSession(tabId, source.sessionId);
        return;
      }
    }
  }

  if (source.sessionId === undefined) {
    captureDebuggerEvent(tabId, method, params);
  }
  if (!watchingTabs.has(tabId)) return;
  if (isBlockedCdpEvent(method)) return;
  const safeParams = sanitizeForwardedCdpEventParams(method, params);
  send?.({
    type: "cdpEvent",
    tabId,
    ...(source.sessionId === undefined ? {} : { sessionId: source.sessionId }),
    method,
    ...(safeParams === undefined ? {} : { params: safeParams }),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  attachedDebuggers.delete(tabId);
  blockedChildSessions.delete(tabId);
  clearIdleDetachTimer(tabId);
  if (openDialogs.delete(tabId) && reason !== "canceled_by_user") {
    const knownTab = shared.get(tabId);
    if (knownTab?.dialog !== undefined) {
      const { dialog: _removed, ...rest } = knownTab;
      shared.set(tabId, rest);
      if (!paused) send?.({ type: "tabUpdated", tab: rest });
    }
  }

  // Synchronous kill switch on user cancel, even during releaseTab or internal detaches.
  if (reason === "canceled_by_user") {
    paused = true;
    void chrome.storage.local.set({ paused: true }).catch(() => undefined);
    const link = send;
    link?.({ type: "state", paused: true });
    const snapshotSharedIds = Array.from(shared.keys());
    const snapshotAttachedIds = Array.from(attachedDebuggers);
    for (const id of snapshotSharedIds) {
      if (shared.delete(id)) link?.({ type: "tabRemoved", tabId: id });
      cleanupTabState(id);
    }
    const previousGroupIds = new Set(amblyGroupIds);
    amblyGroupIds.clear();
    publish();

    serial(async () => {
      const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
      const groupIds = new Set<number>(previousGroupIds);
      for (const group of groups) {
        if (group.title === AMBLY_GROUP_TITLE) groupIds.add(group.id);
      }
      const toUngroup = new Set<number>(snapshotSharedIds);
      for (const tab of tabs) {
        if (tab.id !== undefined && groupIds.has(tab.groupId)) {
          toUngroup.add(tab.id);
        }
      }
      if (toUngroup.size > 0) {
        await chrome.tabs.ungroup(Array.from(toUngroup)).catch(() => undefined);
      }
      const detachIds = new Set<number>([...snapshotSharedIds, ...snapshotAttachedIds]);
      await Promise.all(Array.from(detachIds).map(safeDetach));
      publish();
    });
    return;
  }

  if (internalDetaching.has(tabId) || releasing.has(tabId)) return;
  const known = shared.get(tabId);
  if (known) failedAt.set(tabId, known.url);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") {
    if ("blockedDomains" in changes) {
      blockedDomains = normalizeDomainList(changes["blockedDomains"]?.newValue);
      enforceBlockedDomainsOnShared();
    }
    if ("pairingSecret" in changes || "savedAt" in changes) {
      void connection.restart();
    }
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) {
    void (async () => {
      await loadPersistedState();
      await connection.connect(false);
    })();
  }
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_ID) {
    void toggleTabInAmblyGroup(tab);
  }
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === TOGGLE_SHARE_COMMAND) {
    void toggleTabInAmblyGroup(tab);
  }
});

const ensureContextMenu = async () => {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: "Add/remove tab from Ambly group",
      contexts: ["page", "action"],
    });
  } catch {
    // Ignore context menu setup errors during rapid worker restarts.
  }
};

const detachAllStaleDebuggers = async () => {
  try {
    const targets = await chrome.debugger.getTargets();
    const attached = targets.flatMap(({ attached: isAttached, tabId }) =>
      isAttached && tabId !== undefined && !attachedDebuggers.has(tabId) && !attaching.has(tabId)
        ? [tabId]
        : [],
    );
    await Promise.all(
      attached.map((tabId) =>
        attachedDebuggers.has(tabId) || attaching.has(tabId)
          ? Promise.resolve()
          : safeDetach(tabId),
      ),
    );
  } catch {
    // Ignore if debugger API has no active targets.
  }
};

let stateLoadPromise: Promise<void> | undefined;
const loadPersistedState = (): Promise<void> => {
  if (!stateLoadPromise) {
    stateLoadPromise = (async () => {
      try {
        const [local, session] = await Promise.all([
          chrome.storage.local.get(["blockedDomains", "paused"]),
          chrome.storage.session.get(["activityLog"]),
        ]);
        blockedDomains = normalizeDomainList(local["blockedDomains"]);
        paused = local["paused"] === true;
        if (Array.isArray(session["activityLog"])) {
          activityLog = (session["activityLog"] as ActivityEntry[]).slice(0, MAX_ACTIVITY_ENTRIES);
        }
      } catch {
        // Use defaults if storage is unavailable during initialization.
      }
    })();
  }
  return stateLoadPromise;
};

const bootstrap = async () => {
  if (bootstrapped) return;
  bootstrapped = true;
  await loadPersistedState();
  void detachAllStaleDebuggers();
  publish();
  await connection.connect(true);
};

chrome.runtime.onInstalled.addListener(() => {
  void ensureContextMenu();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap();
});

void bootstrap();
