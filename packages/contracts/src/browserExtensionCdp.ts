/** Ambly fork: no imports, so the Helium extension can bundle this without Effect. */

// chrome.debugger reaches browser-wide state from any tab, which would leak past the Ambly group.
const SESSION_TARGET_ALLOWED = new Set([
  "Target.setAutoAttach",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
]);
const SESSION_DENIED = new Set([
  "Network.getAllCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Storage.getCookies",
  "Storage.setCookies",
  "Storage.clearCookies",
  "Storage.clearDataForOrigin",
  "Storage.clearDataForStorageKey",
]);

/** Session-level CDP commands neither the server nor the extension relays to a tab. */
export const isDeniedCdpSessionCommand = (method: string, params?: unknown): boolean =>
  method.startsWith("Browser.") ||
  (method.startsWith("Target.") && !SESSION_TARGET_ALLOWED.has(method)) ||
  SESSION_DENIED.has(method) ||
  // Another target's id would read a tab outside the group.
  (method === "Target.getTargetInfo" &&
    typeof params === "object" &&
    params !== null &&
    Reflect.get(params, "targetId") !== undefined);
