import { expect, it } from "vite-plus/test";

import { AMBLY_TAB_GROUP_TITLE } from "../../../packages/contracts/src/browserExtension.ts";
import {
  AMBLY_GROUP_TITLE,
  attachableUrl,
  isAttachable,
  isDomainBlocked,
  parseBlockedDomainEntry,
  sharedTabIds,
} from "./tabGroups.ts";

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

it("allows only http, https, and about:blank outside the Web Store", () => {
  expect(isAttachable("https://example.com/")).toBe(true);
  expect(isAttachable("http://127.0.0.1:3000/app")).toBe(true);
  expect(isAttachable("about:blank")).toBe(true);
  for (const url of [
    "",
    "   ",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "blob:https://example.com/1234",
    "about:srcdoc",
    "view-source:https://example.com/",
    "chrome://newtab/",
    "chrome-extension://abc/popup.html",
    "helium://settings/",
    "devtools://devtools/bundled/inspector.html",
    "chrome-untrusted://terminal/",
    "https://chromewebstore.google.com/detail/x",
    "https://sub.chromewebstore.google.com/detail/x",
    "https://chrome.google.com/webstore/detail/x",
    "https://chrome.google.com/WEBSTORE/detail/x",
  ]) {
    expect(isAttachable(url), url).toBe(false);
  }
});

it("matches exact hostnames and subdomains in isDomainBlocked without false positives", () => {
  const blocked = [
    "",
    "   ",
    "  Bank.Example.com  ",
    "1password.com",
    "*.chase.com",
    ".stripe.com",
  ];

  expect(isDomainBlocked("https://bank.example.com/login", blocked)).toBe(true);
  expect(isDomainBlocked("https://BANK.EXAMPLE.COM./login", blocked)).toBe(true);
  expect(isDomainBlocked("https://sub.bank.example.com/account", blocked)).toBe(true);
  expect(isDomainBlocked("https://a.b.1password.com/vault", blocked)).toBe(true);
  expect(isDomainBlocked("https://chase.com/", blocked)).toBe(true);
  expect(isDomainBlocked("https://secure.chase.com/", blocked)).toBe(true);
  expect(isDomainBlocked("https://dashboard.stripe.com/", blocked)).toBe(true);
  expect(isDomainBlocked("https://stripe.com/", blocked)).toBe(true);

  expect(isDomainBlocked("https://mybank.example.com/", blocked)).toBe(false);
  expect(isDomainBlocked("https://not1password.com/", blocked)).toBe(false);
  expect(isDomainBlocked("https://example.com/", blocked)).toBe(false);
  expect(isDomainBlocked("about:blank", blocked)).toBe(false);
  expect(isDomainBlocked("not a url", blocked)).toBe(false);
  expect(isDomainBlocked("https://bank.example.com/", [])).toBe(false);
  expect(isDomainBlocked("https://bank.example.com/", ["", "   "])).toBe(false);
});

it("parses schemes, paths, ports, IDNs, IPv6, and rejects invalid inputs in parseBlockedDomainEntry", () => {
  expect(parseBlockedDomainEntry("  https://Bank.com/login?next=/home  ")).toBe("bank.com");
  expect(parseBlockedDomainEntry("http://sub.bank.com.:8443/path")).toBe("sub.bank.com");
  expect(parseBlockedDomainEntry("bank.com:8443")).toBe("bank.com");
  expect(parseBlockedDomainEntry("bank.com/login")).toBe("bank.com");
  expect(parseBlockedDomainEntry("*.chase.com")).toBe("chase.com");
  expect(parseBlockedDomainEntry(".stripe.com.")).toBe("stripe.com");
  expect(parseBlockedDomainEntry("münchen.de")).toBe("xn--mnchen-3ya.de");
  expect(parseBlockedDomainEntry("https://münchen.de/rathaus")).toBe("xn--mnchen-3ya.de");
  expect(parseBlockedDomainEntry("[::1]")).toBe("::1");
  expect(parseBlockedDomainEntry("[::1]:3000")).toBe("::1");
  expect(parseBlockedDomainEntry("http://[::1]:8080/admin")).toBe("::1");
  expect(parseBlockedDomainEntry("::1")).toBe("::1");
  expect(parseBlockedDomainEntry("127.0.0.1:3000")).toBe("127.0.0.1");

  for (const invalid of [
    "",
    "   ",
    "*",
    "*.",
    "...",
    "https://*.bank.com",
    "not a domain",
    "foo..bar.com",
    "-bad.example.com",
    "file:///etc/passwd",
    "chrome://settings",
    "about:blank",
    "://broken",
    "http://",
  ]) {
    expect(parseBlockedDomainEntry(invalid), invalid).toBeNull();
  }

  expect(isDomainBlocked("https://xn--mnchen-3ya.de/login", ["münchen.de"])).toBe(true);
  expect(isDomainBlocked("https://sub.xn--mnchen-3ya.de/", ["münchen.de"])).toBe(true);
  expect(isDomainBlocked("https://münchen.de/login", ["xn--mnchen-3ya.de"])).toBe(true);
  expect(isDomainBlocked("https://bank.com/other", ["https://bank.com/login"])).toBe(true);
  expect(isDomainBlocked("https://api.bank.com/", ["bank.com:8443"])).toBe(true);
  expect(isDomainBlocked("http://[::1]:3000/dashboard", ["[::1]"])).toBe(true);
  expect(isDomainBlocked("http://[::1]:3000/dashboard", ["::1"])).toBe(true);
  expect(isDomainBlocked("http://[::2]:3000/", ["[::1]"])).toBe(false);
  expect(isDomainBlocked("https://example.com/", ["*", "not a domain", "chrome://settings"])).toBe(
    false,
  );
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
