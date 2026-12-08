import { expect, it } from "vite-plus/test";

import { AMBLY_TAB_GROUP_TITLE } from "../../../packages/contracts/src/browserExtension.ts";
import { AMBLY_GROUP_TITLE, attachableUrl, isAttachable, sharedTabIds } from "./tabGroups.ts";

it("shares only tabs in groups titled Ambly, in any window", () => {
  expect(AMBLY_GROUP_TITLE).toBe(AMBLY_TAB_GROUP_TITLE);
  const groups = [
    { id: 1, title: "Ambly" },
    { id: 2, title: "Ambly" },
    { id: 3, title: "ambly" },
    { id: 4, title: "Ambly work" },
  ];
  const tabs = [
    { id: 10, groupId: 1, url: "https://example.com/" },
    { id: 11, groupId: 2, url: "https://example.org/" },
    { id: 12, groupId: 3, url: "https://example.net/" },
    { id: 13, groupId: 4, url: "https://example.net/" },
    { id: 14, groupId: -1, url: "https://example.net/" },
  ];
  expect(sharedTabIds(tabs, groups)).toEqual(new Set([10, 11]));
});

it("refuses browser-internal pages so a grouped tab waits for an ordinary page", () => {
  expect(isAttachable("https://example.com/")).toBe(true);
  expect(isAttachable("about:blank")).toBe(true);
  for (const url of [
    "",
    "chrome://newtab/",
    "chrome-extension://abc/popup.html",
    "helium://settings/",
    "devtools://devtools/bundled/inspector.html",
    "chrome-untrusted://terminal/",
    "https://chromewebstore.google.com/detail/x",
    "https://chrome.google.com/webstore/detail/x",
  ]) {
    expect(isAttachable(url), url).toBe(false);
  }
});

it("judges a grouped tab by its committed page, not the one it is navigating to", () => {
  // Typing a URL into a grouped new tab: the debugger still sees chrome://newtab/ until commit.
  const typing = { url: "chrome://newtab/", pendingUrl: "https://example.com/" };
  expect(attachableUrl(typing, undefined)).toBeUndefined();
  expect(attachableUrl({ url: "https://example.com/" }, undefined)).toBe("https://example.com/");
  // A failed attach waits for the next navigation, not for the same page.
  expect(attachableUrl({ url: "https://example.com/" }, "https://example.com/")).toBeUndefined();
  expect(attachableUrl({ url: "https://example.org/" }, "https://example.com/")).toBe(
    "https://example.org/",
  );
});
