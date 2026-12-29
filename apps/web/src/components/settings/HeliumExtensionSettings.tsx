import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  AMBLY_TAB_GROUP_TITLE,
  type BrowserExtensionStatus,
} from "@t3tools/contracts/browserExtension";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  ChevronRightIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  FolderOpenIcon,
  MinusIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn, isMacPlatform } from "../../lib/utils";
import { browserExtensionEnvironment } from "../../state/browserExtension";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SettingsLoadingNotice, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const HIDDEN_CODE = "•".repeat(16);
const HELIUM_EXTENSIONS_URL = "helium://extensions";
const MAC_SHARE_TAB_SHORTCUT = "Option+Shift+A";
const DEFAULT_SHARE_TAB_SHORTCUT = "Alt+Shift+A";
const MACOS_GO_TO_FOLDER_SHORTCUT = "Cmd+Shift+G";
const RELOAD_REFRESH_DELAY_MS = 1_200;

type StatusBadgeVariant = "secondary" | "outline" | "warning" | "success";

function formatHomePath(filePath: string, homeDirectory: string | undefined): string {
  if (!homeDirectory) return filePath;
  const normalizedHome = homeDirectory.replace(/[\\/]+$/, "");
  if (!normalizedHome) return filePath;
  if (filePath === normalizedHome) return "~";
  if (filePath.startsWith(`${normalizedHome}/`) || filePath.startsWith(`${normalizedHome}\\`)) {
    return `~${filePath.slice(normalizedHome.length)}`;
  }
  return filePath;
}

function formatTabDomain(url: string): string {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${pathname}`;
  } catch {
    return url;
  }
}

function resolveStatusBadgeVariant(data: BrowserExtensionStatus): StatusBadgeVariant {
  if (!data.paired) return "secondary";
  if (!data.connected) return "outline";
  if (data.paused) return "warning";
  return "success";
}

export function HeliumExtensionSettings() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  if (environmentId === null) return null;
  return <HeliumExtensionForm key={environmentId} environmentId={environmentId} />;
}

function HeliumExtensionForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const homeDirectory = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.homeDirectory,
  );
  const canWriteCode = useAtomValue(
    browserExtensionEnvironment.pairingCode.permissionAtom(environmentId),
  );
  const canUnpair = useAtomValue(browserExtensionEnvironment.unpair.permissionAtom(environmentId));
  const canRevealFolder = useAtomValue(
    browserExtensionEnvironment.revealExtensionFolder.permissionAtom(environmentId),
  );
  const canReloadExtension = useAtomValue(
    browserExtensionEnvironment.reloadExtension.permissionAtom(environmentId),
  );
  const canSetPaused = useAtomValue(
    browserExtensionEnvironment.setPaused.permissionAtom(environmentId),
  );
  const canFocusTab = useAtomValue(
    browserExtensionEnvironment.focusTab.permissionAtom(environmentId),
  );
  const canUnshareTab = useAtomValue(
    browserExtensionEnvironment.unshareTab.permissionAtom(environmentId),
  );
  const canCloseTab = useAtomValue(
    browserExtensionEnvironment.closeTab.permissionAtom(environmentId),
  );

  // Live subscription updates status immediately; unary status query acts as initial/fallback read.
  const subscriptionResult = useAtomValue(
    browserExtensionEnvironment.subscribe({ environmentId, input: {} }),
  );
  const statusQuery = useEnvironmentQuery(
    browserExtensionEnvironment.status({ environmentId, input: {} }),
    m,
  );

  const fetchCode = useAtomCommand(browserExtensionEnvironment.pairingCode, {
    reportFailure: true,
  });
  const unpair = useAtomCommand(browserExtensionEnvironment.unpair, {
    reportFailure: true,
  });
  const revealExtensionFolder = useAtomCommand(browserExtensionEnvironment.revealExtensionFolder, {
    reportFailure: true,
  });
  const reloadExtension = useAtomCommand(browserExtensionEnvironment.reloadExtension, {
    reportFailure: true,
  });
  const setPaused = useAtomCommand(browserExtensionEnvironment.setPaused, {
    reportFailure: true,
  });
  const focusTab = useAtomCommand(browserExtensionEnvironment.focusTab, {
    reportFailure: true,
  });
  const unshareTab = useAtomCommand(browserExtensionEnvironment.unshareTab, {
    reportFailure: true,
  });
  const closeTab = useAtomCommand(browserExtensionEnvironment.closeTab, {
    reportFailure: true,
  });

  const { copyToClipboard: copyCode, isCopied: isCodeCopied } = useCopyToClipboard({
    target: {
      target: "pairing code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the pairing code."),
      failureMessage: msg("Failed to copy the pairing code to the clipboard."),
    },
  });
  const { copyToClipboard: copyExtensionPath, isCopied: isExtensionPathCopied } =
    useCopyToClipboard({
      target: {
        target: "extension folder path",
        unavailableMessage: msg(
          "Clipboard API is unavailable while copying the extension folder path.",
        ),
        failureMessage: msg("Failed to copy the extension folder path to the clipboard."),
      },
    });
  const { copyToClipboard: copyExtensionsUrl, isCopied: isExtensionsUrlCopied } =
    useCopyToClipboard({
      target: {
        target: HELIUM_EXTENSIONS_URL,
        unavailableMessage: msg("Clipboard API is unavailable while copying helium://extensions."),
        failureMessage: msg("Failed to copy helium://extensions to the clipboard."),
      },
    });
  const { copyToClipboard: copyCdpPath, isCopied: isCdpPathCopied } = useCopyToClipboard({
    target: {
      target: "CDP config path",
      unavailableMessage: msg("Clipboard API is unavailable while copying the CDP config path."),
      failureMessage: msg("Failed to copy the CDP config path to the clipboard."),
    },
  });

  const [code, setCode] = useState<string | null>(null);
  const [codeBusy, setCodeBusy] = useState(false);
  const [unpairing, setUnpairing] = useState(false);
  const [revealingFolder, setRevealingFolder] = useState(false);
  const [reloadingExtension, setReloadingExtension] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [busyTabAction, setBusyTabAction] = useState<{
    readonly tabId: number;
    readonly action: "focus" | "unshare" | "close";
  } | null>(null);
  const reloadRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears the reload status refresh timer on unmount
  useEffect(() => {
    return () => {
      if (reloadRefreshTimerRef.current !== null) {
        clearTimeout(reloadRefreshTimerRef.current);
      }
    };
  }, []);

  const data = AsyncResult.getOrElse(subscriptionResult, () => null) ?? statusQuery.data;
  const isInitialLoading =
    data === null &&
    (subscriptionResult._tag === "Initial" || subscriptionResult.waiting || statusQuery.isPending);

  const requestCode = async (rotate: boolean) => {
    if (!canWriteCode || codeBusy || unpairing) return null;
    setCodeBusy(true);
    const result = await fetchCode({ environmentId, input: { rotate } });
    setCodeBusy(false);
    statusQuery.refresh();
    return result._tag === "Success" ? result.value.code : null;
  };

  const handleToggleReveal = async () => {
    if (code !== null) {
      setCode(null);
      return;
    }
    setCode(await requestCode(false));
  };

  const handleCopyCode = async () => {
    const value = code ?? (await requestCode(false));
    if (value !== null) copyCode(value, undefined);
  };

  const handleNewCode = async () => {
    const value = await requestCode(true);
    setCode(value !== null && code !== null ? value : null);
  };

  const handleUnpair = async () => {
    if (!canUnpair || unpairing || codeBusy) return;
    setUnpairing(true);
    const result = await unpair({ environmentId, input: {} });
    setUnpairing(false);
    if (result._tag === "Success") {
      setCode(null);
    }
    statusQuery.refresh();
  };

  const handleRevealFolder = async () => {
    if (!canRevealFolder || revealingFolder) return;
    setRevealingFolder(true);
    const result = await revealExtensionFolder({ environmentId, input: {} });
    setRevealingFolder(false);
    if (result._tag === "Success" && !result.value.opened) {
      toastManager.add({
        type: "warning",
        title: gt`Could not open the extension folder.`,
      });
    }
  };

  const handleReloadExtension = async () => {
    if (!canReloadExtension || reloadingExtension) return;
    setReloadingExtension(true);
    const result = await reloadExtension({ environmentId, input: {} });
    setReloadingExtension(false);
    if (result._tag === "Success") {
      if (result.value.sent) {
        toastManager.add({
          type: "success",
          title: gt`Reloading the Ambly extension in Helium…`,
        });
        if (reloadRefreshTimerRef.current !== null) {
          clearTimeout(reloadRefreshTimerRef.current);
        }
        // Delay fallback refresh so the extension has time to reload and reconnect.
        reloadRefreshTimerRef.current = setTimeout(() => {
          reloadRefreshTimerRef.current = null;
          statusQuery.refresh();
        }, RELOAD_REFRESH_DELAY_MS);
      } else {
        statusQuery.refresh();
        toastManager.add({
          type: "warning",
          title: gt`Connect the Ambly extension in Helium before reloading it.`,
        });
      }
    } else {
      statusQuery.refresh();
    }
  };

  const handleTogglePause = async (paused: boolean) => {
    if (!canSetPaused || togglingPause) return;
    setTogglingPause(true);
    await setPaused({ environmentId, input: { paused } });
    setTogglingPause(false);
    statusQuery.refresh();
  };

  const handleFocusTab = async (tabId: number) => {
    if (!canFocusTab || busyTabAction !== null) return;
    setBusyTabAction({ tabId, action: "focus" });
    await focusTab({ environmentId, input: { tabId } });
    setBusyTabAction(null);
  };

  const handleUnshareTab = async (tabId: number) => {
    if (!canUnshareTab || busyTabAction !== null) return;
    setBusyTabAction({ tabId, action: "unshare" });
    await unshareTab({ environmentId, input: { tabId } });
    setBusyTabAction(null);
    statusQuery.refresh();
  };

  const handleCloseTab = async (tabId: number) => {
    if (!canCloseTab || busyTabAction !== null) return;
    setBusyTabAction({ tabId, action: "close" });
    await closeTab({ environmentId, input: { tabId } });
    setBusyTabAction(null);
    statusQuery.refresh();
  };

  const sectionSetting = setting("helium-extension");

  if (data === null) {
    if (!isInitialLoading) return null;
    return (
      <SettingsSection {...sectionSetting}>
        <div className="px-3 py-3 sm:px-4">
          <SettingsLoadingNotice />
        </div>
      </SettingsSection>
    );
  }

  const statusLabel = !data.paired
    ? gt`Not paired yet`
    : !data.connected
      ? gt`Paired, waiting for Helium`
      : data.paused
        ? gt`Paused in Helium`
        : gt`Connected · ${plural(
            { count: data.tabCount },
            {
              one: part`${{ count: data.tabCount }} tab shared`,
              other: part`${{ count: data.tabCount }} tabs shared`,
            },
          )}`;

  const isMac = isMacPlatform(navigator.platform);
  const shareTabShortcut = isMac ? MAC_SHARE_TAB_SHORTCUT : DEFAULT_SHARE_TAB_SHORTCUT;
  const extensionDisplayPath =
    data.extensionPath !== null ? formatHomePath(data.extensionPath, homeDirectory) : null;
  const cdpDisplayPath = formatHomePath(data.cdpConfigPath, homeDirectory);

  return (
    <SettingsSection
      {...sectionSetting}
      headerAction={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {data.connected ? (
            <Button
              size="xs"
              variant={data.paused ? "warning-outline" : "outline"}
              disabled={!canSetPaused || togglingPause}
              onClick={() => void handleTogglePause(!data.paused)}
            >
              {togglingPause ? (
                <Spinner />
              ) : data.paused ? (
                <PlayIcon aria-hidden />
              ) : (
                <PauseIcon aria-hidden />
              )}
              {data.paused ? <T>Resume agents</T> : <T>Pause agents</T>}
            </Button>
          ) : null}
          <Badge variant={resolveStatusBadgeVariant(data)}>{statusLabel}</Badge>
        </div>
      }
    >
      {data.updateAvailable ? (
        <div className="px-3 py-3 sm:px-4">
          <Alert size="compact" variant="info">
            <RefreshCwIcon aria-hidden />
            <AlertDescription>
              <T>A newer version of the Ambly extension is ready.</T>
            </AlertDescription>
            <AlertAction>
              <Button
                size="xs"
                variant="outline"
                disabled={!canReloadExtension || reloadingExtension}
                onClick={() => void handleReloadExtension()}
              >
                {reloadingExtension ? <Spinner /> : <RefreshCwIcon aria-hidden />}
                <T>Reload extension</T>
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      <SettingsRow
        title={gt`Install extension`}
        description={
          <T>
            Open <code className="font-mono text-foreground">helium://extensions</code>, enable
            Developer mode, click Load unpacked, and select the{" "}
            <code className="font-mono text-foreground">extension</code> folder. Ambly keeps it
            updated automatically.
          </T>
        }
        status={
          extensionDisplayPath !== null ? (
            <code dir="ltr" className="font-mono text-xs break-all select-all">
              {extensionDisplayPath}
            </code>
          ) : (
            gt`Extension folder is not available in this build.`
          )
        }
      >
        <div className="space-y-2 pt-2 pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!canRevealFolder || revealingFolder || data.extensionPath === null}
              onClick={() => void handleRevealFolder()}
            >
              {revealingFolder ? <Spinner /> : <FolderOpenIcon aria-hidden />}
              <T>Open folder</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={data.extensionPath === null}
              onClick={() => {
                if (data.extensionPath !== null) {
                  copyExtensionPath(data.extensionPath, undefined);
                }
              }}
            >
              {isExtensionPathCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              <T>Copy folder path</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => copyExtensionsUrl(HELIUM_EXTENSIONS_URL, undefined)}
            >
              {isExtensionsUrlCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
              {gt`Copy ${{ url: HELIUM_EXTENSIONS_URL }}`}
            </Button>
          </div>
          {isMac ? (
            <p className="text-xs text-muted-foreground">
              <T>
                In Helium's file dialog, press{" "}
                <Var>
                  <Kbd>{MACOS_GO_TO_FOLDER_SHORTCUT}</Kbd>
                </Var>{" "}
                and paste the folder path if the hidden{" "}
                <code className="font-mono text-foreground">.ambly</code> folder does not appear.
              </T>
            </p>
          ) : null}
        </div>
      </SettingsRow>

      <SettingsRow
        title={gt`Pairing code`}
        description={gt`Agents can use the tabs you put in a tab group named "${{ groupName: AMBLY_TAB_GROUP_TITLE }}" in Helium.`}
        control={
          <div className="flex items-center gap-1.5">
            <code dir="ltr" className="font-mono text-xs break-all select-all">
              {code ?? HIDDEN_CODE}
            </code>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!canWriteCode || codeBusy || unpairing}
              aria-label={gt`Copy pairing code`}
              onClick={() => void handleCopyCode()}
            >
              {isCodeCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!canWriteCode || codeBusy || unpairing}
              aria-label={code === null ? gt`Show pairing code` : gt`Hide pairing code`}
              onClick={() => void handleToggleReveal()}
            >
              {code === null ? <EyeIcon aria-hidden /> : <EyeOffIcon aria-hidden />}
            </Button>
          </div>
        }
      >
        <div className="space-y-2 pt-2 pb-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={!canWriteCode || codeBusy || unpairing}
              onClick={() => void handleNewCode()}
            >
              <T>New code</T>
            </Button>
            {data.paired ? (
              <Button
                size="sm"
                variant="destructive-outline"
                disabled={!canUnpair || unpairing || codeBusy}
                onClick={() => void handleUnpair()}
              >
                {unpairing ? <Spinner /> : null}
                <T>Unpair</T>
              </Button>
            ) : null}
            <span className="text-xs text-muted-foreground">
              <T>A new code disconnects the extension until you paste the new code into it.</T>
            </span>
          </div>
          <p className="text-xs text-muted-foreground">
            <T>
              Once paired, new agent threads automatically get built-in{" "}
              <code className="font-mono text-foreground">helium-browser</code> tools, with no
              external MCP setup needed.
            </T>
          </p>
        </div>
      </SettingsRow>

      {data.connected ? (
        <SettingsRow
          title={gt`Shared tabs`}
          control={
            data.tabs.length > 0 ? (
              <Badge size="sm" variant="secondary">
                {data.tabs.length}
              </Badge>
            ) : undefined
          }
        >
          {data.tabs.length === 0 ? (
            <p className="pt-1 pb-2 text-xs text-muted-foreground">
              <T>
                No tabs shared yet. Click the Ambly icon in Helium (or press{" "}
                <Var>
                  <Kbd>{shareTabShortcut}</Kbd>
                </Var>
                ) to add tabs to the &ldquo;<Var>{AMBLY_TAB_GROUP_TITLE}</Var>&rdquo; group.
              </T>
            </p>
          ) : (
            <div className="pt-2 pb-2">
              <ul className="divide-y divide-border/50 overflow-hidden rounded-lg border border-border/60 bg-background/60">
                {data.tabs.map((tab) => {
                  const trimmedTitle = tab.title.trim();
                  const domain = formatTabDomain(tab.url);
                  const displayTitle = trimmedTitle || domain;
                  const isUnsharing =
                    busyTabAction?.tabId === tab.tabId && busyTabAction.action === "unshare";
                  const isClosing =
                    busyTabAction?.tabId === tab.tabId && busyTabAction.action === "close";
                  return (
                    <li
                      key={tab.tabId}
                      className="flex items-center gap-2 px-2.5 py-2 transition-colors hover:bg-accent/40"
                    >
                      <button
                        type="button"
                        disabled={!canFocusTab || busyTabAction !== null}
                        aria-label={gt`Focus tab ${{ title: displayTitle }} in Helium`}
                        onClick={() => void handleFocusTab(tab.tabId)}
                        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 shrink-0 rounded-full",
                            tab.active ? "bg-success" : "bg-muted-foreground/30",
                          )}
                        />
                        <span className="min-w-0 flex-1">
                          <span
                            dir="auto"
                            className="block truncate text-xs font-medium text-foreground"
                          >
                            {displayTitle}
                          </span>
                          {trimmedTitle ? (
                            <span
                              dir="ltr"
                              className="block truncate font-mono text-2xs text-muted-foreground"
                            >
                              {domain}
                            </span>
                          ) : null}
                        </span>
                      </button>
                      {tab.dialog ? (
                        tab.dialog.message ? (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Badge size="sm" variant="warning">
                                  <TriangleAlertIcon aria-hidden />
                                  <T>Dialog open</T>
                                </Badge>
                              }
                            />
                            <TooltipPopup side="top">{tab.dialog.message}</TooltipPopup>
                          </Tooltip>
                        ) : (
                          <Badge size="sm" variant="warning">
                            <TriangleAlertIcon aria-hidden />
                            <T>Dialog open</T>
                          </Badge>
                        )
                      ) : null}
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-muted"
                                disabled={!canUnshareTab || busyTabAction !== null}
                                aria-label={gt`Remove ${{ title: displayTitle }} from ${{ groupName: AMBLY_TAB_GROUP_TITLE }} group`}
                                onClick={() => void handleUnshareTab(tab.tabId)}
                              >
                                {isUnsharing ? <Spinner /> : <MinusIcon aria-hidden />}
                              </Button>
                            }
                          />
                          <TooltipPopup side="top">
                            {gt`Remove tab from ${{ groupName: AMBLY_TAB_GROUP_TITLE }} group`}
                          </TooltipPopup>
                        </Tooltip>
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <Button
                                size="icon-xs"
                                variant="ghost-destructive"
                                disabled={!canCloseTab || busyTabAction !== null}
                                aria-label={gt`Close tab ${{ title: displayTitle }} in Helium`}
                                onClick={() => void handleCloseTab(tab.tabId)}
                              >
                                {isClosing ? <Spinner /> : <XIcon aria-hidden />}
                              </Button>
                            }
                          />
                          <TooltipPopup side="top">
                            <T>Close tab in Helium</T>
                          </TooltipPopup>
                        </Tooltip>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </SettingsRow>
      ) : null}

      <details className="group px-3 sm:px-4">
        <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3.5 shrink-0 transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none"
          />
          <T>Advanced</T>
        </summary>
        <div className="space-y-2 pt-1 pb-3">
          <p className="text-xs text-muted-foreground">
            <T>
              External CDP clients such as Playwright or{" "}
              <code className="font-mono text-foreground">chrome-devtools-mcp</code> can connect
              using this local config file:
            </T>
          </p>
          <div className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-background/60 px-2.5 py-1.5">
            <code
              dir="ltr"
              className="min-w-0 truncate font-mono text-xs text-foreground select-all"
            >
              {cdpDisplayPath}
            </code>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={gt`Copy CDP config path`}
              onClick={() => copyCdpPath(data.cdpConfigPath, undefined)}
            >
              {isCdpPathCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
            </Button>
          </div>
        </div>
      </details>
    </SettingsSection>
  );
}
