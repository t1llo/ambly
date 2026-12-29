import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type ClientErrorSource, sendingTelemetryTier } from "@t3tools/contracts/server";
import { extractAppStackFrames, scrubErrorTag } from "@t3tools/shared/telemetryScrub";

import { getClientTelemetryTier } from "~/cloud/publicConfig";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { primaryServerConfigAtom, serverEnvironment } from "~/state/server";

// Local fork: client error reporting never leaves the browser.
const CLIENT_ERROR_REPORTING_ENABLED = false as boolean;

// One report per error class and place in a session; the server throttles across sessions.
const reported = new Set<string>();
const MAX_REPORTED = 50;

/**
 * What a report says about an error: its class and app frames. Undefined when there is no error
 * value, as in the `error` event browsers fire for a ResizeObserver loop.
 */
export function describeClientError(error: unknown) {
  if (error === null || error === undefined) return undefined;
  return {
    errorTag: scrubErrorTag(error instanceof Error ? error.name : typeof error),
    appFrames: extractAppStackFrames(error),
  };
}

/**
 * Reports an error to the primary host as its class and app frames, never its message. It leaves
 * only when this device and that host are both at Full, so a Minimal host never receives it.
 */
export function reportClientError(source: ClientErrorSource, error: unknown): void {
  if (!CLIENT_ERROR_REPORTING_ENABLED) return;
  if (getClientTelemetryTier() !== "full") return;
  const environmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const status = appAtomRegistry.get(primaryServerConfigAtom)?.observability.telemetry;
  if (environmentId === null || status === undefined || sendingTelemetryTier(status) !== "full") {
    return;
  }
  const described = describeClientError(error);
  if (described === undefined) return;
  const { errorTag, appFrames } = described;
  const key = `${source}|${errorTag}|${appFrames[0] ?? ""}`;
  if (reported.has(key) || reported.size >= MAX_REPORTED) return;
  reported.add(key);
  void runAtomCommand(
    appAtomRegistry,
    serverEnvironment.reportClientError,
    {
      environmentId,
      input: { runtime: window.desktopBridge ? "desktop" : "web", source, errorTag, appFrames },
    },
    { reportFailure: false },
  );
}

/** Reports uncaught errors and unhandled rejections of this window. */
export function startClientErrorReporting(): void {
  if (!CLIENT_ERROR_REPORTING_ENABLED) return;
  window.addEventListener("error", (event) => reportClientError("window.error", event.error));
  window.addEventListener("unhandledrejection", (event) =>
    reportClientError("window.unhandledrejection", event.reason),
  );
}
