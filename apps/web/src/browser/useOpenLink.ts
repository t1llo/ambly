import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { recordVisitForThread } from "~/browserHistoryStore";
import type { PluginUiContext } from "~/plugins/pluginTypes";
import { isRegistrationActiveForContext, usePluginUiRegistry } from "~/plugins/pluginUiRegistry";
import { readThreadShell } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";

import {
  canOpenLinksInApp,
  resolveBrowserLinkTargetPreference,
  resolveLinkTarget,
  type ResolveLinkTargetInput,
} from "./browserLinkTarget";
import { isBrowserSettingsReadError, openUrlInPreview } from "./openFileInPreview";
import { useOpenInSystemBrowser } from "./useOpenInSystemBrowser";

const NO_MODIFIER = { metaKey: false, ctrlKey: false } as const;

type PluginLinkInterceptorOutcome =
  | { readonly handled: true }
  | { readonly handled: false; readonly url: string };

async function runPluginLinkInterceptors(
  url: string,
  targetThreadRef: ScopedThreadRef | null | undefined,
): Promise<PluginLinkInterceptorOutcome> {
  const { linkInterceptors, pluginRecords } = usePluginUiRegistry.getState();
  if (linkInterceptors.length === 0) {
    return { handled: false, url };
  }
  const environmentId = targetThreadRef?.environmentId ?? null;
  const threadId = targetThreadRef?.threadId ?? null;
  const projectId = targetThreadRef ? (readThreadShell(targetThreadRef)?.projectId ?? null) : null;
  const active = linkInterceptors
    .filter((entry) =>
      isRegistrationActiveForContext(entry, pluginRecords, environmentId, projectId),
    )
    .toSorted((left, right) => (right.priority ?? 0) - (left.priority ?? 0));
  if (active.length === 0) {
    return { handled: false, url };
  }

  let currentUrl = url;
  for (const interceptor of active) {
    const ctx: PluginUiContext = {
      environmentId: interceptor.environmentId,
      projectId,
      threadId,
    };
    let matched = false;
    try {
      matched = interceptor.match(currentUrl, ctx);
    } catch (error) {
      console.error(`[plugins] link interceptor match threw for ${interceptor.pluginId}`, error);
      continue;
    }
    if (!matched) continue;
    let result: unknown;
    try {
      result = await interceptor.handle(currentUrl, ctx);
    } catch (error) {
      console.error(`[plugins] link interceptor handle threw for ${interceptor.pluginId}`, error);
      continue;
    }
    if (result === true) {
      return { handled: true };
    }
    if (typeof result === "string" && result.trim().length > 0) {
      currentUrl = result;
    }
  }
  return { handled: false, url: currentUrl };
}

/** Rejects on settings read failure without opening a browser, or if the system-browser fallback fails. */
export function useOpenLink(threadRef: ScopedThreadRef | null | undefined): (
  url: string,
  options?: {
    readonly event?: ResolveLinkTargetInput["event"];
    readonly threadRef?: ScopedThreadRef | undefined;
  },
) => Promise<void> {
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const openInSystemBrowser = useOpenInSystemBrowser(threadRef?.environmentId ?? null);
  return async (url, options = {}) => {
    const targetThreadRef = options.threadRef ?? threadRef;
    const intercepted = await runPluginLinkInterceptors(url, targetThreadRef);
    if (intercepted.handled) return;
    const resolvedUrl = intercepted.url;
    const target = resolveLinkTarget({
      url: resolvedUrl,
      event: options.event ?? NO_MODIFIER,
      preference: await resolveBrowserLinkTargetPreference(),
      canOpenInApp: canOpenLinksInApp(targetThreadRef),
    });
    if (target === "app" && targetThreadRef) {
      const result = await openUrlInPreview({
        threadRef: targetThreadRef,
        url: resolvedUrl,
        openPreview,
      });
      if (isAtomCommandInterrupted(result)) return;
      if (result._tag === "Success") {
        recordVisitForThread(targetThreadRef, resolvedUrl);
        return;
      }
      const failure = squashAtomCommandFailure(result);
      if (isBrowserSettingsReadError(failure)) throw failure;
      console.error(result.cause);
    }
    await openInSystemBrowser(resolvedUrl);
  };
}
