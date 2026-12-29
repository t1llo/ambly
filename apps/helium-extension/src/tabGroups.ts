import { isAllowedNavigationUrl } from "../../../packages/contracts/src/browserExtensionCdp.ts";

/** Copy of AMBLY_TAB_GROUP_TITLE; importing contracts would bundle Effect. */
export const AMBLY_GROUP_TITLE = "Ambly";

export const sharedTabIds = (
  tabs: ReadonlyArray<{ readonly id?: number; readonly groupId: number; readonly url?: string }>,
  groups: ReadonlyArray<{ readonly id: number; readonly title?: string }>,
): Set<number> => {
  const shared = new Set(
    groups.filter((group) => group.title === AMBLY_GROUP_TITLE).map((group) => group.id),
  );
  const ids = new Set<number>();
  for (const tab of tabs) {
    if (tab.id !== undefined && shared.has(tab.groupId)) ids.add(tab.id);
  }
  return ids;
};

/** Only http:, https:, and about:blank outside the Chrome Web Store can be shared/controlled. */
export const isAttachable = (url: string): boolean => isAllowedNavigationUrl(url);

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

const normalizeUrlHostname = (hostname: string): string | null => {
  const lowered = hostname.trim().toLowerCase();
  if (lowered.length === 0) return null;
  if (lowered.startsWith("[") && lowered.endsWith("]")) {
    const ipv6 = lowered.slice(1, -1);
    return ipv6.length > 0 ? ipv6 : null;
  }
  const stripped = lowered.replace(/\.+$/, "");
  if (stripped.length === 0) return null;
  const labels = stripped.split(".");
  if (!labels.every((label) => DNS_LABEL.test(label))) return null;
  return stripped;
};

/** Parses a blocked-domain entry (bare host, wildcard, host:port, URL, IDN, or IPv6) to a canonical lowercase ASCII host. */
export const parseBlockedDomainEntry = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  const hasScheme = trimmed.includes("://");
  let candidate = trimmed;
  if (!hasScheme) {
    candidate = candidate.replace(/^\*\./, "").replace(/^\.+/, "");
    if (candidate.length === 0) return null;
    // Wrap bare IPv6 literals so previously canonicalized entries round-trip cleanly.
    const colonCount = candidate.split(":").length - 1;
    if (colonCount >= 2 && !candidate.startsWith("[") && !candidate.includes("/")) {
      candidate = `[${candidate}]`;
    }
  }

  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? candidate : `https://${candidate}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  return normalizeUrlHostname(parsed.hostname);
};

/** Matches exact hostname or `.domain` suffix, case-insensitive, ignoring blank or invalid entries. */
export const isDomainBlocked = (url: string, blockedDomains: ReadonlyArray<string>): boolean => {
  if (blockedDomains.length === 0 || !URL.canParse(url)) return false;
  const hostname = normalizeUrlHostname(new URL(url).hostname);
  if (hostname === null) return false;
  for (const rawEntry of blockedDomains) {
    const domain = parseBlockedDomainEntry(rawEntry);
    if (domain === null) continue;
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
};

/**
 * The URL to attach a grouped tab at, or undefined while it must wait. Judged on the committed
 * page: chrome.debugger checks that one, and a failed URL only retries after a navigation.
 */
export const attachableUrl = (
  tab: { readonly url?: string },
  failedUrl: string | undefined,
): string | undefined => {
  const url = tab.url ?? "";
  return isAttachable(url) && url !== failedUrl ? url : undefined;
};
