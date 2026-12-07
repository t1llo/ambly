import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  clearPendingUsage,
  commandPaletteUsageKey,
  composerSlashCommandUsageKey,
  flushUsage,
  registerFeatureUsageSender,
  setFeatureUsageEnabled,
  settingsRouteUsageKey,
  shortcutUsageKey,
  trackUsage,
} from "./featureUsage";

afterEach(() => {
  vi.useRealTimers();
  registerFeatureUsageSender(null);
  clearPendingUsage();
  setFeatureUsageEnabled(true);
});

describe("featureUsage", () => {
  it("batches events on a 30s cadence and drops sender failures silently", async () => {
    vi.useFakeTimers();
    const sent: Array<ReadonlyArray<{ readonly key: string; readonly count: number }>> = [];
    registerFeatureUsageSender(async ({ events }) => {
      sent.push(events);
      return { enabled: true };
    });

    trackUsage("ui:palette:chat.new");
    trackUsage("ui:palette:chat.new");
    trackUsage("ui:shortcut:diff.toggle");
    trackUsage("invalid key with spaces");
    trackUsage("ui:palette:/Users/secret/path");

    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sent).toEqual([
      [
        { key: "ui:palette:chat.new", count: 2 },
        { key: "ui:shortcut:diff.toggle", count: 1 },
      ],
    ]);

    registerFeatureUsageSender(async () => {
      throw new Error("Method not found");
    });
    trackUsage("ui:sidebar:working");
    await expect(flushUsage()).resolves.toBeUndefined();
  });

  it("stops counting when the server reports counting is disabled", async () => {
    const sender = vi.fn(async () => ({ enabled: false }));
    registerFeatureUsageSender(sender);

    trackUsage("ui:settings:general");
    await flushUsage();
    expect(sender).toHaveBeenCalledTimes(1);

    trackUsage("ui:settings:keybindings");
    await flushUsage();
    expect(sender).toHaveBeenCalledTimes(1);
  });

  it("maps UI actions to closed keys without leaking ids or paths", () => {
    expect(shortcutUsageKey("chat.new")).toBe("ui:shortcut:chat.new");
    expect(shortcutUsageKey("script.my-secret-script.run")).toBe("ui:shortcut:script.run");

    expect(
      commandPaletteUsageKey({ value: "action:new-thread", shortcutCommand: "chat.new" }),
    ).toBe("ui:palette:chat.new");
    expect(commandPaletteUsageKey({ value: "thread:env-1:thread-secret-id" })).toBe(
      "ui:palette:thread.open",
    );
    expect(commandPaletteUsageKey({ value: "action:add-project:env-1:github" })).toBe(
      "ui:palette:action.add-project",
    );
    expect(commandPaletteUsageKey({ value: "/Users/me/private-repo" })).toBe("ui:palette:other");

    expect(settingsRouteUsageKey("/settings/keybindings")).toBe("ui:settings:keybindings");
    expect(settingsRouteUsageKey("/settings/unknown-route")).toBeNull();

    expect(composerSlashCommandUsageKey("clear", "builtin")).toBe("ui:slash:clear");
    expect(composerSlashCommandUsageKey("my-private-repo-cmd", "provider")).toBe(
      "ui:slash:provider",
    );
  });
});
