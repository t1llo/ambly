import type {
  BrowserExtensionTab,
  ExtensionToServer,
  ServerToExtension,
} from "../../../packages/contracts/src/browserExtension.ts";
import { isDeniedCdpSessionCommand } from "../../../packages/contracts/src/browserExtensionCdp.ts";
import {
  RECONNECT_ALARM,
  createConnection,
  parseJson,
  type ConnectionStatus,
} from "./connection.ts";
import { AMBLY_GROUP_TITLE, attachableUrl, isAttachable, sharedTabIds } from "./tabGroups.ts";

type Send = (message: ExtensionToServer) => void;
type CdpCommand = Extract<ServerToExtension, { type: "cdp" }>;

const CDP_VERSION = "1.3";
// MV3 stops a worker after 30 s without events. Socket traffic keeps it alive,
// and resending the tab list is a no-op for the server.
const HEARTBEAT_MS = 20_000;
const BADGE_COLORS = { connected: "#2563eb", idle: "#9ca3af" };

let send: Send | undefined;
let heartbeat: ReturnType<typeof setInterval> | undefined;
let status: ConnectionStatus = "connecting";
let published = "";

/** Attached tabs, exactly as announced to the server. */
const shared = new Map<number, BrowserExtensionTab>();
/** Grouped tabs whose attach failed, with the URL it failed on; retried once the URL changes. */
const failedAt = new Map<number, string>();
/** Tabs that releaseTab is detaching and reattaching; their commands wait for it. */
const releasing = new Map<number, Promise<void>>();

let queue = Promise.resolve();
/** Tab membership changes run one at a time so attach, detach and announcements never interleave. */
const serial = (task: () => Promise<void>) => {
  queue = queue.then(task).catch((error: unknown) => console.warn("Ambly:", error));
};

const publish = () => {
  const next = JSON.stringify({ state: status, tabCount: shared.size });
  if (next === published) return;
  published = next;
  void chrome.storage.session.set({ status: { state: status, tabCount: shared.size } });
  void chrome.action.setBadgeText({ text: " " });
  void chrome.action.setBadgeBackgroundColor({
    color: status === "connected" ? BADGE_COLORS.connected : BADGE_COLORS.idle,
  });
};

const tabInfo = (tabId: number, tab: chrome.tabs.Tab, fallbackUrl = ""): BrowserExtensionTab => ({
  tabId,
  url: tab.url || tab.pendingUrl || fallbackUrl,
  title: tab.title ?? "",
});

const attach = async (tabId: number) => {
  try {
    await chrome.debugger.attach({ tabId }, CDP_VERSION);
    return true;
  } catch {
    // A session can outlive the worker that made it; drop ours and try once more.
    try {
      await chrome.debugger.detach({ tabId });
      await chrome.debugger.attach({ tabId }, CDP_VERSION);
      return true;
    } catch {
      return false;
    }
  }
};

const detach = (tabId: number) => chrome.debugger.detach({ tabId }).catch(() => undefined);

const unshare = (tabId: number) => {
  if (shared.delete(tabId)) send?.({ type: "tabRemoved", tabId });
};

const reconcile = async (announce: boolean) => {
  const link = send;
  if (!link) return;
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
  const wanted = sharedTabIds(tabs, groups);
  for (const tabId of failedAt.keys()) if (!wanted.has(tabId)) failedAt.delete(tabId);
  for (const tabId of shared.keys()) {
    if (wanted.has(tabId)) continue;
    unshare(tabId);
    await detach(tabId);
  }
  for (const tab of tabs) {
    if (tab.id === undefined || !wanted.has(tab.id)) continue;
    const next = tabInfo(tab.id, tab);
    const known = shared.get(tab.id);
    if (known) {
      if (tab.url && !isAttachable(tab.url)) {
        unshare(tab.id);
        await detach(tab.id);
      } else if (known.url !== next.url || known.title !== next.title) {
        shared.set(tab.id, next);
        if (announce) link({ type: "tabUpdated", tab: next });
      }
      continue;
    }
    const failedUrl = failedAt.get(tab.id);
    if (failedUrl !== tab.url) failedAt.delete(tab.id);
    const url = attachableUrl(tab, failedUrl);
    if (url === undefined) continue;
    if (send !== link) return;
    if (!(await attach(tab.id))) {
      failedAt.set(tab.id, url);
      continue;
    }
    failedAt.delete(tab.id);
    shared.set(tab.id, next);
    if (announce) link({ type: "tabAdded", tab: next });
  }
  publish();
};

let reconcileQueued = false;
const scheduleReconcile = () => {
  if (reconcileQueued || !send) return;
  reconcileQueued = true;
  serial(async () => {
    reconcileQueued = false;
    await reconcile(true);
  });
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

const runCdp = async ({ id, tabId, sessionId, method, params }: CdpCommand) => {
  const link = send;
  await releasing.get(tabId);
  if (!shared.has(tabId)) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32000, message: "Tab is not shared." },
    });
  }
  // The server refuses these too; checking here keeps the group the limit if the secret leaks.
  if (isDeniedCdpSessionCommand(method, params)) {
    return link?.({
      type: "cdpResult",
      id,
      error: { code: -32601, message: "Not allowed through the Ambly extension" },
    });
  }
  try {
    const target = sessionId === undefined ? { tabId } : { tabId, sessionId };
    const result = await chrome.debugger.sendCommand(target, method, params);
    link?.({ type: "cdpResult", id, result: result ?? {} });
  } catch (error) {
    link?.({ type: "cdpResult", id, error: cdpError(error) });
  }
};

const createTab = async (requestId: string, url: string) => {
  const link = send;
  if (!link) return;
  let tabId: number | undefined;
  try {
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] });
    const tab = await chrome.tabs.create({
      url,
      active: false,
      ...(window.id === undefined ? {} : { windowId: window.id }),
    });
    tabId = tab.id;
    if (tabId === undefined) throw new Error("The browser did not return a tab id.");
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    const group = groups.find((candidate) => candidate.title === AMBLY_GROUP_TITLE);
    if (group) {
      await chrome.tabs.group({ tabIds: tabId, groupId: group.id });
    } else {
      const groupId = await chrome.tabs.group({
        tabIds: tabId,
        createProperties: { windowId: tab.windowId },
      });
      await chrome.tabGroups.update(groupId, { title: AMBLY_GROUP_TITLE, color: "blue" });
    }
    if (!(await attach(tabId))) throw new Error(`Cannot debug ${url}.`);
    const info = tabInfo(tabId, tab, url);
    shared.set(tabId, info);
    // tabAdded first, so the server knows the target when it answers the client.
    link({ type: "tabAdded", tab: info });
    link({ type: "tabCreated", requestId, tabId });
    publish();
  } catch (error) {
    if (tabId !== undefined) await chrome.tabs.remove(tabId).catch(() => undefined);
    const message = error instanceof Error ? error.message : String(error);
    link({ type: "tabCreated", requestId, error: message });
  }
};

/** Reattaching resets what agents changed on the tab (emulation, interception) while keeping it shared. */
const releaseTab = (tabId: number) => {
  if (!shared.has(tabId) || releasing.has(tabId)) return;
  const released = new Promise<void>((resolve) =>
    serial(async () => {
      try {
        const known = shared.get(tabId);
        if (!known) return;
        await detach(tabId);
        if (await attach(tabId)) return;
        failedAt.set(tabId, known.url);
        unshare(tabId);
        publish();
      } finally {
        releasing.delete(tabId);
        resolve();
      }
    }),
  );
  releasing.set(tabId, released);
};

const activateTab = async (tabId: number) => {
  const tab = await chrome.tabs.update(tabId, { active: true });
  if (tab) await chrome.windows.update(tab.windowId, { focused: true });
};

const receive = (message: ServerToExtension) => {
  switch (message.type) {
    case "cdp":
      return void runCdp(message);
    case "createTab":
      return serial(() => createTab(message.requestId, message.url));
    case "closeTab":
      if (shared.has(message.tabId)) void chrome.tabs.remove(message.tabId).catch(() => undefined);
      return;
    case "activateTab":
      if (shared.has(message.tabId)) void activateTab(message.tabId).catch(() => undefined);
      return;
    case "releaseTab":
      return releaseTab(message.tabId);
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
      next({ type: "tabs", tabs: Array.from(shared.values()) });
      heartbeat = setInterval(
        () => next({ type: "tabs", tabs: Array.from(shared.values()) }),
        HEARTBEAT_MS,
      );
      publish();
    });
  },
  message: receive,
  closed: () => {
    send = undefined;
    clearInterval(heartbeat);
    serial(async () => {
      const tabIds = Array.from(shared.keys());
      shared.clear();
      failedAt.clear();
      await Promise.all(tabIds.map(detach));
      publish();
    });
  },
  status: (next) => {
    status = next;
    publish();
  },
});

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  const pageChanged = change.url !== undefined || change.title !== undefined;
  const relevant = shared.has(tabId) || tab.groupId !== -1;
  if (change.groupId !== undefined || (pageChanged && relevant)) scheduleReconcile();
});
chrome.tabs.onRemoved.addListener((tabId) => {
  failedAt.delete(tabId);
  if (shared.has(tabId)) scheduleReconcile();
});
chrome.tabs.onAttached.addListener(scheduleReconcile);
chrome.tabGroups.onUpdated.addListener(scheduleReconcile);
chrome.tabGroups.onRemoved.addListener(scheduleReconcile);

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined || !shared.has(tabId)) return;
  send?.({
    type: "cdpEvent",
    tabId,
    ...(source.sessionId === undefined ? {} : { sessionId: source.sessionId }),
    method,
    ...(params === undefined ? {} : { params }),
  });
});

chrome.debugger.onDetach.addListener((source, reason) => {
  const tabId = source.tabId;
  if (tabId === undefined || releasing.has(tabId)) return;
  serial(async () => {
    const known = shared.get(tabId);
    if (!known) return;
    unshare(tabId);
    // The user dismissed the debugging banner: stop sharing the tab rather than reattach.
    if (reason === "canceled_by_user") await chrome.tabs.ungroup(tabId).catch(() => undefined);
    else failedAt.set(tabId, known.url);
    publish();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && ("pairingSecret" in changes || "savedAt" in changes)) {
    void connection.restart();
  }
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === RECONNECT_ALARM) void connection.connect(false);
});

// Sessions outlive a restarted worker; their banner would suggest agents still reach ungrouped tabs.
serial(async () => {
  const [targets, tabs, groups] = await Promise.all([
    chrome.debugger.getTargets(),
    chrome.tabs.query({}),
    chrome.tabGroups.query({}),
  ]);
  const wanted = sharedTabIds(tabs, groups);
  const stale = targets.flatMap(({ attached, tabId }) =>
    attached && tabId !== undefined && !wanted.has(tabId) ? [tabId] : [],
  );
  await Promise.all(stale.map(detach));
});

void connection.connect(true);
