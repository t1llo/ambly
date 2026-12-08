/** Copy of AMBLY_TAB_GROUP_TITLE; importing contracts would bundle Effect. */
export const AMBLY_GROUP_TITLE = "Ambly";

const BLOCKED_PROTOCOLS = new Set([
  "chrome:",
  "chrome-extension:",
  "chrome-untrusted:",
  "devtools:",
  "helium:",
]);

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

/** chrome.debugger refuses browser pages and the Web Store, so those tabs wait for a navigation. */
export const isAttachable = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname, pathname } = new URL(url);
  if (BLOCKED_PROTOCOLS.has(protocol)) return false;
  if (hostname === "chromewebstore.google.com") return false;
  return !(hostname === "chrome.google.com" && pathname.startsWith("/webstore"));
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
