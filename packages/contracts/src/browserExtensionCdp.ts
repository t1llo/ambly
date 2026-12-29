/** Ambly fork: no imports, so the Helium extension can bundle this without Effect. */

// chrome.debugger reaches browser-wide state from any tab, which would leak past the Ambly group.
const SESSION_TARGET_ALLOWED = new Set([
  "Target.setAutoAttach",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
]);

const SESSION_DENIED_DOMAINS = [
  "Browser.",
  "Autofill.",
  "WebAuthn.",
  "FedCm.",
  "BackgroundService.",
  "ServiceWorker.",
  "Extensions.",
  "SystemInfo.",
  "Tethering.",
  "DeviceAccess.",
  "BluetoothEmulation.",
  "FileSystem.",
  "Storage.",
  "CacheStorage.",
  "IndexedDB.",
  "DOMStorage.",
  "Fetch.",
  "IO.",
  "PWA.",
  "Cast.",
  "Tracing.",
  "Security.",
] as const;

const SESSION_DENIED = new Set([
  "Network.getAllCookies",
  "Network.getCookies",
  "Network.setCookie",
  "Network.setCookies",
  "Network.deleteCookies",
  "Network.clearBrowserCookies",
  "Network.clearBrowserCache",
  "Network.loadNetworkResource",
  "Network.getResponseBody",
  "Network.getRequestPostData",
  "DOM.setFileInputFiles",
  "Page.setDownloadBehavior",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.addScriptToEvaluateOnLoad",
  "Page.createIsolatedWorld",
  "Page.setBypassCSP",
  "Page.navigateToHistoryEntry",
]);

// ExtraInfo events carry raw HttpOnly Cookie, Authorization, and Set-Cookie headers.
const BLOCKED_CDP_EVENTS = new Set([
  "Network.requestWillBeSentExtraInfo",
  "Network.responseReceivedExtraInfo",
]);

const MUTATING_CDP_DOMAINS = [
  "Emulation.",
  "Fetch.",
  "Debugger.",
  "Overlay.",
  "Security.",
] as const;

const MUTATING_CDP_METHODS = new Set([
  "Page.addScriptToEvaluateOnNewDocument",
  "Network.setExtraHTTPHeaders",
  "Network.setUserAgentOverride",
  "Network.emulateNetworkConditions",
  "Network.setBlockedURLs",
  "Network.setCacheDisabled",
  "Network.setBypassServiceWorker",
]);

const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
]);

const SENSITIVE_HEADER_NAME_PATTERN =
  /(?:auth|token|secret|api[-_]?key|apikey|cookie|session|credential|password)/i;

const SENSITIVE_HEADER_VALUE_PATTERN = /^\s*(?:bearer|basic)\s+/i;

const SENSITIVE_URL_PARAM_PATTERN =
  /(?:token|code|api[-_]?key|apikey|key|secret|sig|signature|auth|password|passwd|pwd|session|credential|x-amz-signature|x-amz-security-token|x-amz-credential)/i;

const MAX_FALLBACK_URL_LENGTH = 500;

const isSensitiveHeaderValue = (value: unknown): boolean =>
  Array.isArray(value)
    ? value.some((entry) => SENSITIVE_HEADER_VALUE_PATTERN.test(String(entry)))
    : value !== null && value !== undefined && SENSITIVE_HEADER_VALUE_PATTERN.test(String(value));

export const redactSensitiveHeaders = (headers: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(headers).map(([name, value]) => {
      if (
        SENSITIVE_HEADER_NAMES.has(name.toLowerCase()) ||
        SENSITIVE_HEADER_NAME_PATTERN.test(name) ||
        isSensitiveHeaderValue(value)
      ) {
        return [name, "[redacted]"];
      }
      return [
        name,
        Array.isArray(value)
          ? value.map(String).join(", ")
          : value === null || value === undefined
            ? ""
            : String(value),
      ];
    }),
  );

const decodeQueryKey = (rawKey: string): string => {
  try {
    return decodeURIComponent(rawKey.replaceAll("+", " "));
  } catch {
    return rawKey;
  }
};

const redactQueryString = (raw: string): { readonly value: string; readonly changed: boolean } => {
  let changed = false;
  const parts = raw.split("&").map((part) => {
    const eq = part.indexOf("=");
    if (eq === -1) return part;
    const rawKey = part.slice(0, eq);
    if (!SENSITIVE_URL_PARAM_PATTERN.test(decodeQueryKey(rawKey))) return part;
    changed = true;
    return `${rawKey}=[redacted]`;
  });
  return { value: changed ? parts.join("&") : raw, changed };
};

export const redactSensitiveUrl = (url: string): string => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url.slice(0, MAX_FALLBACK_URL_LENGTH);
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    parsed.username = "";
    parsed.password = "";
  }

  if (parsed.search.length > 1) {
    const redacted = redactQueryString(parsed.search.slice(1));
    if (redacted.changed) {
      parsed.search = `?${redacted.value}`;
    }
  }

  if (parsed.hash.length > 1) {
    const hashBody = parsed.hash.slice(1);
    const qIndex = hashBody.indexOf("?");
    const eqIndex = hashBody.indexOf("=");
    if (qIndex !== -1 && (eqIndex === -1 || qIndex < eqIndex)) {
      const redacted = redactQueryString(hashBody.slice(qIndex + 1));
      if (redacted.changed) {
        parsed.hash = `#${hashBody.slice(0, qIndex + 1)}${redacted.value}`;
      }
    } else if (eqIndex !== -1) {
      const redacted = redactQueryString(hashBody);
      if (redacted.changed) {
        parsed.hash = `#${redacted.value}`;
      }
    }
  }

  return parsed.toString();
};

export const isBlockedCdpEvent = (method: string): boolean => BLOCKED_CDP_EVENTS.has(method);

export const isAllowedChildTargetType = (type: unknown): boolean =>
  type === "iframe" || type === "worker";

export const isMutatingCdpCommand = (method: string): boolean =>
  MUTATING_CDP_METHODS.has(method) ||
  MUTATING_CDP_DOMAINS.some((prefix) => method.startsWith(prefix));

const normalizePathSegments = (pathname: string): string => {
  const segments: string[] = [];
  for (const part of pathname.split(/[/\\]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  return `/${segments.join("/")}`;
};

/** Allows only about:blank and http(s) URLs outside the Chrome Web Store. */
export const isAllowedNavigationUrl = (url: string): boolean => {
  if (typeof url !== "string") return false;
  const trimmed = url.trim();
  if (trimmed.length === 0) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (
    parsed.protocol === "about:" &&
    parsed.pathname.toLowerCase() === "blank" &&
    parsed.search === "" &&
    parsed.hash === ""
  ) {
    return true;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host.length === 0) return false;
  if (host === "chromewebstore.google.com" || host.endsWith(".chromewebstore.google.com")) {
    return false;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return false;
  }
  if (
    host === "chrome.google.com" &&
    normalizePathSegments(decodedPath).toLowerCase().startsWith("/webstore")
  ) {
    return false;
  }
  return true;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;

/** Session-level CDP commands neither the server nor the extension relays to a tab. */
export const isDeniedCdpSessionCommand = (
  method: string,
  params?: unknown,
  _tabOrigin?: string,
): boolean => {
  if (
    SESSION_DENIED_DOMAINS.some((prefix) => method.startsWith(prefix)) ||
    (method.startsWith("Target.") && !SESSION_TARGET_ALLOWED.has(method)) ||
    SESSION_DENIED.has(method)
  ) {
    return true;
  }

  const record = asRecord(params);

  // Another target's id would read or detach a tab outside the group.
  if (
    (method === "Target.getTargetInfo" || method === "Target.detachFromTarget") &&
    record?.["targetId"] !== undefined
  ) {
    return true;
  }

  if (method === "Page.navigate") {
    const url = record?.["url"];
    if (typeof url !== "string" || !isAllowedNavigationUrl(url)) return true;
  }

  return false;
};
