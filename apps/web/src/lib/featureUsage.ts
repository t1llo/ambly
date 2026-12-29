import {
  AMBLY_USAGE_KEY_PATTERN,
  AMBLY_USAGE_MAX_BATCH,
  AMBLY_USAGE_MAX_KEY_LENGTH,
  AMBLY_USAGE_SETTINGS_SECTIONS,
  type AmblyUsageRecordInput,
} from "@t3tools/contracts/amblyUsage";
import type { KeybindingCommand } from "@t3tools/contracts/keybindings";

const FLUSH_INTERVAL_MS = 30_000;
const MAX_PENDING_KEYS = 500;

const SETTINGS_SECTION_SET: ReadonlySet<string> = new Set(AMBLY_USAGE_SETTINGS_SECTIONS);
const KNOWN_SLASH_COMMANDS: ReadonlySet<string> = new Set([
  "model",
  "side",
  "btw",
  "clear",
  "usage-limits",
  "compact",
]);
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const STATIC_PALETTE_VALUES: ReadonlySet<string> = new Set([
  "find-current-thread",
  "find-in-browser-page",
  "new-project:existing",
  "port-forward:open",
  "port-forward:copy",
  "port-forward:stop",
  "port-forward:hint",
]);

type FeatureUsageSender = (
  input: AmblyUsageRecordInput,
) => Promise<{ readonly enabled: boolean } | null>;

let enabled = true;
let sender: FeatureUsageSender | null = null;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let listenersInstalled = false;
const pending = new Map<string, number>();

function clearFlushTimer(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function scheduleFlush(): void {
  if (flushTimer !== null || pending.size === 0 || !enabled || sender === null) {
    return;
  }
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushUsage();
  }, FLUSH_INTERVAL_MS);
}

function isValidUsageKey(key: string): boolean {
  return key.length <= AMBLY_USAGE_MAX_KEY_LENGTH && AMBLY_USAGE_KEY_PATTERN.test(key);
}

export function trackUsage(key: string): void {
  if (!enabled || !isValidUsageKey(key)) return;
  const existing = pending.get(key);
  if (existing !== undefined) {
    pending.set(key, Math.min(10_000, existing + 1));
  } else {
    if (pending.size >= MAX_PENDING_KEYS) return;
    pending.set(key, 1);
  }
  scheduleFlush();
}

export async function flushUsage(): Promise<void> {
  clearFlushTimer();
  if (flushing || !enabled || pending.size === 0 || sender === null) {
    return;
  }
  const events: Array<{ key: string; count: number }> = [];
  for (const [key, count] of pending) {
    events.push({ key, count });
    pending.delete(key);
    if (events.length >= AMBLY_USAGE_MAX_BATCH) break;
  }
  flushing = true;
  try {
    const response = await sender({ events });
    if (response?.enabled === false) {
      enabled = false;
      pending.clear();
    }
  } catch {
    // Older servers without ambly.usage.record and transient disconnects drop silently.
  } finally {
    flushing = false;
    if (enabled && pending.size > 0) {
      scheduleFlush();
    }
  }
}

export function setFeatureUsageEnabled(nextEnabled: boolean): void {
  enabled = nextEnabled;
  if (!nextEnabled) {
    clearFlushTimer();
    pending.clear();
  } else if (pending.size > 0) {
    scheduleFlush();
  }
}

export function clearPendingUsage(): void {
  clearFlushTimer();
  pending.clear();
}

export function registerFeatureUsageSender(nextSender: FeatureUsageSender | null): void {
  sender = nextSender;
  if (sender === null) {
    clearFlushTimer();
    return;
  }
  if (!listenersInstalled && typeof window !== "undefined") {
    listenersInstalled = true;
    window.addEventListener("pagehide", () => {
      void flushUsage();
    });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
          void flushUsage();
        }
      });
    }
  }
  if (enabled && pending.size > 0) {
    scheduleFlush();
  }
}

function normalizeShortcutCommand(command: KeybindingCommand): string {
  return command.startsWith("script.") && command.endsWith(".run") ? "script.run" : command;
}

export function shortcutUsageKey(command: KeybindingCommand): string {
  return `ui:shortcut:${normalizeShortcutCommand(command)}`;
}

export function commandPaletteUsageKey(item: {
  readonly value: string;
  readonly shortcutCommand?: KeybindingCommand;
}): string {
  if (item.shortcutCommand !== undefined) {
    return `ui:palette:${normalizeShortcutCommand(item.shortcutCommand)}`;
  }
  const { value } = item;
  if (STATIC_PALETTE_VALUES.has(value)) {
    return `ui:palette:${value}`;
  }
  if (value.startsWith("thread:")) {
    return "ui:palette:thread.open";
  }
  if (value.startsWith("theme:")) {
    return "ui:palette:theme.select";
  }
  if (value.startsWith("appearance:")) {
    const mode = value.slice("appearance:".length);
    return SAFE_SEGMENT.test(mode) ? `ui:palette:appearance.${mode}` : "ui:palette:appearance";
  }
  if (value.startsWith("thread-action:")) {
    const id = value.slice("thread-action:".length);
    return SAFE_SEGMENT.test(id) ? `ui:palette:thread-action.${id}` : "ui:palette:thread-action";
  }
  if (value.startsWith("setting:")) {
    const id = value.slice("setting:".length);
    return SAFE_SEGMENT.test(id) ? `ui:palette:setting.${id}` : "ui:palette:setting";
  }
  if (value.startsWith("port-forward:start:")) {
    return "ui:palette:port-forward.start";
  }
  if (value.startsWith("port-forward:")) {
    return "ui:palette:port-forward";
  }
  if (value.startsWith("action:add-project:")) {
    return "ui:palette:action.add-project";
  }
  if (value.startsWith("action:workspace-focus:")) {
    const direction = value.slice("action:workspace-focus:".length);
    return SAFE_SEGMENT.test(direction)
      ? `ui:palette:action.workspace-focus.${direction}`
      : "ui:palette:action.workspace-focus";
  }
  if (value.startsWith("action:")) {
    const slug = value.slice("action:".length);
    if (!slug.includes(":") && SAFE_SEGMENT.test(slug)) {
      return `ui:palette:action.${slug}`;
    }
    return "ui:palette:action.other";
  }
  return "ui:palette:other";
}

export function settingsRouteUsageKey(pathname: string): string | null {
  if (!pathname.startsWith("/settings/")) return null;
  const section = pathname.slice("/settings/".length).split("/")[0] ?? "";
  return SETTINGS_SECTION_SET.has(section) ? `ui:settings:${section}` : null;
}

export function composerSlashCommandUsageKey(
  command: string,
  kind: "builtin" | "provider",
): string {
  if (kind === "builtin" || KNOWN_SLASH_COMMANDS.has(command)) {
    return KNOWN_SLASH_COMMANDS.has(command) ? `ui:slash:${command}` : "ui:slash:other";
  }
  return "ui:slash:provider";
}
