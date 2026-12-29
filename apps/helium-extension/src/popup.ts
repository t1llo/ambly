import type { BrowserExtensionTab } from "../../../packages/contracts/src/browserExtension.ts";
import type { ConnectionStatus } from "./connection.ts";
import { decodePairingCode } from "./proof.ts";
import { AMBLY_GROUP_TITLE, parseBlockedDomainEntry } from "./tabGroups.ts";

interface ActivityEntry {
  readonly id: string;
  readonly ts: number;
  readonly tabId?: number;
  readonly action: string;
  readonly detail?: string;
  readonly ok: boolean;
}

interface BackgroundStateResponse {
  readonly status?: ConnectionStatus;
  readonly paused?: boolean;
  readonly tabs?: ReadonlyArray<BrowserExtensionTab>;
  readonly activityLog?: ReadonlyArray<ActivityEntry>;
  readonly blockedDomains?: ReadonlyArray<string>;
  readonly activeTabId?: number;
  readonly activeTabShared?: boolean;
  readonly activeTabAttachable?: boolean;
  readonly activeTabBlockReason?: "internal" | "blocked" | null;
  readonly version?: string;
  readonly updateAvailable?: boolean;
}

const TOGGLE_SHARE_COMMAND = "toggle-share-tab";
const STORAGE_RENDER_DEBOUNCE_MS = 120;
const IGNORED_LOCAL_STORAGE_KEYS = new Set(["lastPort"]);

const element = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const versionEl = element<HTMLSpanElement>("version");
const statusDot = element<HTMLSpanElement>("status-dot");
const statusText = element<HTMLSpanElement>("status-text");
const reconnectBtn = element<HTMLButtonElement>("reconnect-btn");
const pauseBtn = element<HTMLButtonElement>("pause-btn");
const updateBanner = element<HTMLDivElement>("update-banner");
const reloadBtn = element<HTMLButtonElement>("reload-btn");
const shareBtn = element<HTMLButtonElement>("share-btn");
const newTabBtn = element<HTMLButtonElement>("new-tab-btn");
const shareHint = element<HTMLParagraphElement>("share-hint");
const tabsCount = element<HTMLSpanElement>("tabs-count");
const tabsList = element<HTMLUListElement>("tabs-list");
const tabsEmpty = element<HTMLParagraphElement>("tabs-empty");
const activitySection = element<HTMLDetailsElement>("activity-section");
const activityCount = element<HTMLSpanElement>("activity-count");
const activityList = element<HTMLUListElement>("activity-list");
const blockedCount = element<HTMLSpanElement>("blocked-count");
const blockedInput = element<HTMLTextAreaElement>("blocked-input");
const blockedWarning = element<HTMLParagraphElement>("blocked-warning");
const blockedSaved = element<HTMLSpanElement>("blocked-saved");
const pairingSection = element<HTMLDetailsElement>("pairing-section");
const pairingSummary = element<HTMLSpanElement>("pairing-summary");
const pairForm = element<HTMLFormElement>("pair-form");
const codeInput = element<HTMLInputElement>("code-input");
const pairError = element<HTMLParagraphElement>("pair-error");
const pairingHint = element<HTMLParagraphElement>("pairing-hint");
const unpairBtn = element<HTMLButtonElement>("unpair-btn");

pairingHint.textContent = `Tab group: "${AMBLY_GROUP_TITLE}"`;

let currentActiveTabId: number | undefined;
let currentActiveTabShared = false;
let lastPairingMode: "paired" | "unpaired" | undefined;
let autoReconnectAttempted = false;
let hasInvalidDomainDraft = false;
let blockedSaveTimer: ReturnType<typeof setTimeout> | undefined;
let savedBadgeTimer: ReturnType<typeof setTimeout> | undefined;
let renderTimer: ReturnType<typeof setTimeout> | undefined;
let renderSeq = 0;
let lastSavedDomainsKey = "";

const sendMessage = async <T = unknown>(
  message: Record<string, unknown>,
): Promise<T | undefined> => {
  try {
    return await chrome.runtime.sendMessage<T>(message);
  } catch {
    return undefined;
  }
};

// Link aria-describedby only while visible so hidden error text isn't announced prematurely.
const setFieldError = (
  field: HTMLInputElement | HTMLTextAreaElement,
  errorEl: HTMLElement,
  message: string | null,
): void => {
  const errorId = errorEl.id;
  const ids = (field.getAttribute("aria-describedby") ?? "")
    .split(/\s+/)
    .filter((id) => id.length > 0 && id !== errorId);
  if (message) {
    errorEl.textContent = message;
    errorEl.hidden = false;
    field.setAttribute("aria-invalid", "true");
    ids.push(errorId);
  } else {
    errorEl.textContent = "";
    errorEl.hidden = true;
    field.setAttribute("aria-invalid", "false");
  }
  if (ids.length > 0) field.setAttribute("aria-describedby", ids.join(" "));
  else field.removeAttribute("aria-describedby");
};

const hostnameOf = (url: string): string => {
  if (!url) return "";
  if (url === "about:blank") return "about:blank";
  try {
    const parsed = new URL(url);
    return parsed.hostname || url;
  } catch {
    return url;
  }
};

const formatRelativeTime = (ts: number): string => {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 3) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
};

const formatShortcutForOs = (raw: string): string => {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const isMac =
    typeof navigator !== "undefined" &&
    /mac/i.test(navigator.platform || navigator.userAgent || "");
  if (!isMac || !trimmed.includes("+")) return trimmed;
  const macSymbols: Record<string, string> = {
    command: "⌘",
    meta: "⌘",
    macctrl: "⌃",
    ctrl: "⌃",
    control: "⌃",
    alt: "⌥",
    option: "⌥",
    shift: "⇧",
  };
  return trimmed
    .split("+")
    .map((part) => macSymbols[part.trim().toLowerCase()] ?? part.trim())
    .join("");
};

const loadToggleShortcut = async (): Promise<void> => {
  try {
    const commands = await chrome.commands?.getAll?.();
    const match = commands?.find((cmd) => cmd.name === TOGGLE_SHARE_COMMAND);
    const shortcut = match?.shortcut ? formatShortcutForOs(match.shortcut) : "";
    tabsEmpty.textContent = shortcut
      ? `Click 'Share this tab' or press ${shortcut} to let agents see a tab.`
      : "Click 'Share this tab' to let agents see a tab.";
  } catch {
    tabsEmpty.textContent = "Click 'Share this tab' to let agents see a tab.";
  }
};

const parseDomainsWithValidation = (
  raw: string,
): { readonly valid: string[]; readonly invalid: string[] } => {
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(/[\n,]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parsed = parseBlockedDomainEntry(trimmed);
    if (parsed === null) {
      invalid.push(trimmed);
      continue;
    }
    if (seen.has(parsed)) continue;
    seen.add(parsed);
    valid.push(parsed);
  }
  return { valid, invalid };
};

const formatInvalidDomainsWarning = (invalid: ReadonlyArray<string>): string | null => {
  if (invalid.length === 0) return null;
  if (invalid.length === 1) {
    return `Could not parse "${invalid[0]}". Valid entries were saved.`;
  }
  const preview = invalid
    .slice(0, 2)
    .map((entry) => `"${entry}"`)
    .join(", ");
  const suffix = invalid.length > 2 ? ` (+${invalid.length - 2} more)` : "";
  return `Could not parse ${invalid.length} entries (${preview}${suffix}). Valid entries were saved.`;
};

const describeStatus = (
  state: ConnectionStatus,
  tabCount: number,
  paused: boolean,
  updateAvailable: boolean,
): { readonly label: string; readonly tone: string } => {
  if (paused) return { label: "Paused", tone: "paused" };
  if (updateAvailable) {
    return {
      label:
        state === "connected"
          ? `Connected · ${tabCount} ${tabCount === 1 ? "tab" : "tabs"} · Update ready`
          : "Update ready",
      tone: "update",
    };
  }
  switch (state) {
    case "unpaired":
      return { label: "Not paired", tone: "idle" };
    case "connecting":
      return { label: "Connecting…", tone: "connecting" };
    case "connected":
      return {
        label: `Connected · ${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`,
        tone: "connected",
      };
    case "disconnected":
      return { label: "Not connected", tone: "idle" };
    case "replaced":
      return { label: "Another browser active · retrying", tone: "paused" };
    case "revoked":
      return { label: "Pairing rejected", tone: "error" };
  }
};

const scheduleRender = (delayMs = STORAGE_RENDER_DEBOUNCE_MS): void => {
  if (renderTimer !== undefined) clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    renderTimer = undefined;
    void render();
  }, delayMs);
};

const renderTabs = (tabs: ReadonlyArray<BrowserExtensionTab>): void => {
  tabsCount.textContent = String(tabs.length);
  tabsList.textContent = "";

  if (tabs.length === 0) {
    tabsList.hidden = true;
    tabsEmpty.hidden = false;
    return;
  }

  tabsList.hidden = false;
  tabsEmpty.hidden = true;

  for (const tab of tabs) {
    const item = document.createElement("li");
    item.className = "tab-item";

    const mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = "tab-main";
    mainBtn.addEventListener("click", () => {
      void sendMessage({ type: "ambly:focusTab", tabId: tab.tabId }).then(() => scheduleRender());
    });

    const dot = document.createElement("span");
    dot.className = "tab-active-dot";
    dot.dataset.active = tab.active ? "true" : "false";
    dot.setAttribute("aria-hidden", "true");

    const meta = document.createElement("span");
    meta.className = "tab-meta";

    const title = document.createElement("span");
    title.className = "tab-title";
    const host = hostnameOf(tab.url);
    title.textContent = tab.title.trim() || host || `Tab ${tab.tabId}`;

    const sub = document.createElement("span");
    sub.className = "tab-host";
    const tags: string[] = [];
    if (host) tags.push(host);
    if (tab.loading) tags.push("loading…");
    if (tab.dialog) tags.push(`${tab.dialog.type} open`);
    sub.textContent = tags.join(" · ");

    meta.append(title, sub);
    mainBtn.append(dot, meta);

    const actions = document.createElement("div");
    actions.className = "tab-actions";

    const unshareBtn = document.createElement("button");
    unshareBtn.type = "button";
    unshareBtn.className = "icon-btn";
    unshareBtn.textContent = "−";
    unshareBtn.setAttribute("aria-label", `Remove ${title.textContent} from Ambly`);
    unshareBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void sendMessage({ type: "ambly:unshareTab", tabId: tab.tabId }).then(() => scheduleRender());
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "icon-btn close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", `Close ${title.textContent}`);
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      void sendMessage({ type: "ambly:closeTab", tabId: tab.tabId }).then(() => scheduleRender());
    });

    actions.append(unshareBtn, closeBtn);
    item.append(mainBtn, actions);
    tabsList.append(item);
  }
};

const renderActivity = (
  entries: ReadonlyArray<ActivityEntry>,
  tabs: ReadonlyArray<BrowserExtensionTab>,
): void => {
  const recent = entries.slice(0, 8);
  activityList.textContent = "";

  if (recent.length === 0) {
    activitySection.hidden = true;
    return;
  }

  activitySection.hidden = false;
  activityCount.textContent = String(recent.length);

  const tabHosts = new Map<number, string>();
  for (const tab of tabs) {
    const host = hostnameOf(tab.url);
    if (host) tabHosts.set(tab.tabId, host);
  }

  for (const entry of recent) {
    const li = document.createElement("li");
    li.className = "activity-row";

    const left = document.createElement("span");
    left.className = "activity-main";

    const actionSpan = document.createElement("span");
    actionSpan.className = "activity-action";
    actionSpan.dataset.ok = entry.ok ? "true" : "false";
    actionSpan.textContent = entry.action;
    left.append(actionSpan);

    let contextText = "";
    if (entry.detail && /^https?:\/\//i.test(entry.detail)) {
      contextText = hostnameOf(entry.detail);
    } else if (entry.tabId !== undefined && tabHosts.has(entry.tabId)) {
      contextText = tabHosts.get(entry.tabId) ?? "";
    } else if (entry.detail) {
      contextText = entry.detail;
    }

    if (contextText) {
      left.append(` · ${contextText}`);
    }

    const time = document.createElement("span");
    time.className = "activity-time";
    time.textContent = formatRelativeTime(entry.ts);

    li.append(left, time);
    activityList.append(li);
  }
};

const renderBlockedDomains = (domains: ReadonlyArray<string>): void => {
  blockedCount.textContent = String(domains.length);
  blockedCount.hidden = domains.length === 0;
  const serialized = domains.join("\n");
  lastSavedDomainsKey = domains.join(",");
  if (document.activeElement !== blockedInput && !hasInvalidDomainDraft) {
    blockedInput.value = serialized;
  }
};

const saveBlockedDomains = async (): Promise<void> => {
  const { valid, invalid } = parseDomainsWithValidation(blockedInput.value);
  hasInvalidDomainDraft = invalid.length > 0;
  setFieldError(blockedInput, blockedWarning, formatInvalidDomainsWarning(invalid));

  const key = valid.join(",");
  if (key === lastSavedDomainsKey) return;
  lastSavedDomainsKey = key;
  blockedCount.textContent = String(valid.length);
  blockedCount.hidden = valid.length === 0;
  const res = await sendMessage<{ ok?: boolean }>({
    type: "ambly:setBlockedDomains",
    domains: valid,
  });
  if (res?.ok !== false) {
    blockedSaved.hidden = false;
    if (savedBadgeTimer !== undefined) clearTimeout(savedBadgeTimer);
    savedBadgeTimer = setTimeout(() => {
      blockedSaved.hidden = true;
    }, 1_600);
  }
};

const render = async (): Promise<void> => {
  const seq = ++renderSeq;
  const [bgState, local, session] = await Promise.all([
    sendMessage<BackgroundStateResponse>({ type: "ambly:getState" }),
    chrome.storage.local.get(["pairingSecret", "blockedDomains"]),
    chrome.storage.session.get(["status", "paused", "activityLog", "updateAvailable"]),
  ]);
  if (seq !== renderSeq) return;

  const paired = typeof local["pairingSecret"] === "string" && local["pairingSecret"].length > 0;
  const storedStatus = (session["status"] ?? {}) as {
    state?: ConnectionStatus;
    tabCount?: number;
    paused?: boolean;
  };

  const state: ConnectionStatus = paired
    ? (bgState?.status ?? storedStatus.state ?? "connecting")
    : "unpaired";
  const paused = bgState?.paused ?? storedStatus.paused ?? session["paused"] === true;
  const updateAvailable = bgState?.updateAvailable ?? session["updateAvailable"] === true;
  const tabs = bgState?.tabs ?? [];
  const activityLog =
    bgState?.activityLog ??
    (Array.isArray(session["activityLog"]) ? (session["activityLog"] as ActivityEntry[]) : []);
  const blockedDomains =
    bgState?.blockedDomains ??
    (Array.isArray(local["blockedDomains"]) ? (local["blockedDomains"] as string[]) : []);

  if (paired && state === "disconnected" && !autoReconnectAttempted) {
    autoReconnectAttempted = true;
    void sendMessage({ type: "ambly:reconnect" });
  }

  const version = bgState?.version ?? chrome.runtime.getManifest?.().version;
  if (version) {
    versionEl.textContent = `v${version}`;
    versionEl.hidden = false;
  }

  const tabCount = bgState?.tabs !== undefined ? tabs.length : (storedStatus.tabCount ?? 0);
  const statusInfo = describeStatus(state, tabCount, paused, updateAvailable);
  statusDot.dataset.tone = statusInfo.tone;
  statusText.textContent = statusInfo.label;

  updateBanner.hidden = !updateAvailable;
  reconnectBtn.hidden = !paired || state !== "disconnected";

  pauseBtn.dataset.paused = paused ? "true" : "false";
  pauseBtn.textContent = paused ? "Resume" : "Pause";
  pauseBtn.disabled = !paired;

  currentActiveTabId = bgState?.activeTabId;
  currentActiveTabShared = bgState?.activeTabShared === true;
  const activeTabAttachable = bgState?.activeTabAttachable !== false;
  const activeTabBlockReason = bgState?.activeTabBlockReason ?? null;
  shareBtn.dataset.shared = currentActiveTabShared ? "true" : "false";
  shareBtn.textContent = currentActiveTabShared ? "Remove this tab" : "+ Share this tab";
  shareBtn.disabled =
    currentActiveTabId === undefined || (!currentActiveTabShared && !activeTabAttachable);
  const showShareHint =
    !currentActiveTabShared && currentActiveTabId !== undefined && !activeTabAttachable;
  shareHint.hidden = !showShareHint;
  if (showShareHint) {
    shareHint.textContent =
      activeTabBlockReason === "blocked"
        ? "Protected domain (blocked below)"
        : "Internal browser pages can't be shared";
    shareHint.dataset.reason = activeTabBlockReason ?? "internal";
  } else {
    delete shareHint.dataset.reason;
  }

  renderTabs(tabs);
  renderActivity(activityLog, tabs);
  renderBlockedDomains(blockedDomains);

  const needsPairing = !paired || state === "revoked";
  const nextMode = needsPairing ? "unpaired" : "paired";
  pairingSummary.textContent = needsPairing
    ? state === "revoked"
      ? "Pairing code rejected · Enter new code"
      : "Pair with Ambly"
    : "Paired · Manage pairing code / Unpair";
  if (lastPairingMode !== nextMode) {
    pairingSection.open = needsPairing;
    lastPairingMode = nextMode;
  }
  unpairBtn.hidden = !paired;
  unpairBtn.disabled = !paired;
};

reloadBtn.addEventListener("click", () => {
  reloadBtn.disabled = true;
  reloadBtn.textContent = "Reloading…";
  void sendMessage({ type: "ambly:reloadExtension" });
});

reconnectBtn.addEventListener("click", () => {
  reconnectBtn.disabled = true;
  reconnectBtn.textContent = "Reconnecting…";
  void sendMessage({ type: "ambly:reconnect" }).then(() => {
    reconnectBtn.disabled = false;
    reconnectBtn.textContent = "Reconnect";
    scheduleRender();
  });
});

pauseBtn.addEventListener("click", () => {
  void sendMessage({ type: "ambly:togglePause" });
});

shareBtn.addEventListener("click", () => {
  if (currentActiveTabShared && currentActiveTabId !== undefined) {
    void sendMessage({ type: "ambly:unshareTab", tabId: currentActiveTabId }).then(() =>
      scheduleRender(),
    );
  } else {
    void sendMessage({ type: "ambly:shareActiveTab" }).then(() => scheduleRender());
  }
});

newTabBtn.addEventListener("click", () => {
  void sendMessage({ type: "ambly:newTab" }).then(() => scheduleRender());
});

blockedInput.addEventListener("input", () => {
  if (blockedSaveTimer !== undefined) clearTimeout(blockedSaveTimer);
  blockedSaveTimer = setTimeout(() => {
    void saveBlockedDomains();
  }, 250);
});

blockedInput.addEventListener("change", () => {
  if (blockedSaveTimer !== undefined) clearTimeout(blockedSaveTimer);
  void saveBlockedDomains();
});

blockedInput.addEventListener("blur", () => {
  if (blockedSaveTimer !== undefined) clearTimeout(blockedSaveTimer);
  void saveBlockedDomains();
});

codeInput.addEventListener("input", () => {
  if (!pairError.hidden) setFieldError(codeInput, pairError, null);
});

pairForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const code = codeInput.value.trim();
  if (decodePairingCode(code) === undefined) {
    setFieldError(
      codeInput,
      pairError,
      "Invalid pairing code. Copy the 43-character code from Ambly Settings.",
    );
    codeInput.focus();
    return;
  }
  setFieldError(codeInput, pairError, null);
  codeInput.value = "";
  autoReconnectAttempted = false;
  // savedAt ensures re-saving the same pairing code still restarts the socket.
  void chrome.storage.local.set({ pairingSecret: code, savedAt: Date.now() });
});

unpairBtn.addEventListener("click", () => {
  autoReconnectAttempted = false;
  void chrome.storage.local.remove(["pairingSecret", "savedAt", "revoked", "backoffUntil"]);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" && area !== "session") return;
  const keys = Object.keys(changes);
  if (keys.length === 0) return;
  if (area === "local" && keys.every((key) => IGNORED_LOCAL_STORAGE_KEYS.has(key))) return;
  scheduleRender(STORAGE_RENDER_DEBOUNCE_MS);
});

void loadToggleShortcut();
void render();
