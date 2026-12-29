import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";

/** Ambly fork: protocol between the Helium extension and the local server. All sockets are 127.0.0.1. */

/** Fixed by the manifest `key` in apps/helium-extension, so the ID is stable for unpacked loads. */
export const HELIUM_EXTENSION_ID = "kajiflhcfkanagdeeopfglpohdeenmah";
export const HELIUM_EXTENSION_PUBLIC_KEY =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAukm3nVH05T4TeZ8KPZMU+EhjylaOZRnXp7uBDueoe9RmJP3IEB8Z7wCgEr+Q1Nz6VZ1TuTbhOxxbZ+1V6Q+r1F97qpkVaYrbGNuj0oGd7uQShRbC3XIE0Oh/IDK1872KITRMh9TzJAjKDeqL7OOTJGELzAryfvlTF60tb4pX75V4IbvnNUQzoSuBN7Skfc0ZK1+HrnXEI5cQ042NvFnk9/qx6QcyQWYVe7Nxd4/LV0Nh2J7UTfLbmbcVJkdK+AzuS5cALqjvS4EqXvSdoAfYeJumyzAluq+LIjiVyDGz4xbaqx+d3QPoKW1+pecbGYJYvTjwfNGktYZqiNK6U2vdwwIDAQAB";

export const BROWSER_EXTENSION_ROUTE = "/api/browser-extension";
export const BROWSER_EXTENSION_CDP_ROUTE = "/api/browser-extension/cdp";
export const BROWSER_EXTENSION_MCP_ROUTE = "/mcp/helium-browser";
export const AMBLY_TAB_GROUP_TITLE = "Ambly";
export const BROWSER_EXTENSION_PORT_RANGE = { first: 3773, last: 3793 } as const;

/** Close frames the server sends when it drops an extension; none should trigger a reconnect loop. */
export const BROWSER_EXTENSION_CLOSE = {
  replaced: { code: 4001, reason: "replaced" },
  revoked: { code: 4002, reason: "revoked" },
  proofRejected: { code: 4003, reason: "proofRejected" },
} as const;
export type BrowserExtensionClose =
  (typeof BROWSER_EXTENSION_CLOSE)[keyof typeof BROWSER_EXTENSION_CLOSE];

export const BROWSER_EXTENSION_WS_METHODS = {
  status: "browserExtension.status",
  subscribe: "browserExtension.subscribe",
  pairingCode: "browserExtension.pairingCode",
  revealExtensionFolder: "browserExtension.revealExtensionFolder",
  reloadExtension: "browserExtension.reloadExtension",
  focusTab: "browserExtension.focusTab",
  closeTab: "browserExtension.closeTab",
  setPaused: "browserExtension.setPaused",
  unshareTab: "browserExtension.unshareTab",
  unpair: "browserExtension.unpair",
} as const;

export const BrowserExtensionDialog = Schema.Struct({
  type: Schema.String,
  message: Schema.String,
});
export type BrowserExtensionDialog = typeof BrowserExtensionDialog.Type;

export const BrowserExtensionTab = Schema.Struct({
  tabId: Schema.Number,
  url: Schema.String,
  title: Schema.String,
  active: Schema.optional(Schema.Boolean),
  loading: Schema.optional(Schema.Boolean),
  windowId: Schema.optional(Schema.Number),
  index: Schema.optional(Schema.Number),
  pinned: Schema.optional(Schema.Boolean),
  audible: Schema.optional(Schema.Boolean),
  muted: Schema.optional(Schema.Boolean),
  groupId: Schema.optional(Schema.Number),
  openerTabId: Schema.optional(Schema.Number),
  dialog: Schema.optional(BrowserExtensionDialog),
});
export type BrowserExtensionTab = typeof BrowserExtensionTab.Type;

const CdpTarget = {
  tabId: Schema.Number,
  sessionId: Schema.optional(Schema.String),
};

const ExtensionRpcError = Schema.Struct({
  code: Schema.Number,
  message: Schema.String,
});

export const ServerToExtension = Schema.Union([
  Schema.Struct({ type: Schema.Literal("challenge"), nonce: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("serverProof"),
    proof: Schema.String,
    updateAvailable: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("serverState"), updateAvailable: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("setPaused"), paused: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("pong"), ts: Schema.optional(Schema.Number) }),
  Schema.Struct({
    type: Schema.Literal("cdp"),
    id: Schema.Number,
    ...CdpTarget,
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("action"),
    id: Schema.Number,
    tabId: Schema.optional(Schema.Number),
    action: Schema.String,
    params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
  Schema.Struct({
    type: Schema.Literal("createTab"),
    requestId: Schema.String,
    url: Schema.String,
    active: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("createTabs"),
    requestId: Schema.String,
    urls: Schema.Array(Schema.String),
    active: Schema.optional(Schema.Boolean),
    waitUntil: Schema.optional(Schema.Literals(["none", "domcontentloaded", "load"])),
    timeoutMs: Schema.optional(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("closeTab"),
    requestId: Schema.optional(Schema.String),
    tabId: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("closeTabs"),
    requestId: Schema.String,
    tabIds: Schema.Array(Schema.Number),
  }),
  Schema.Struct({
    type: Schema.Literal("unshareTab"),
    requestId: Schema.optional(Schema.String),
    tabId: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal("activateTab"),
    requestId: Schema.optional(Schema.String),
    tabId: Schema.Number,
    focusWindow: Schema.optional(Schema.Boolean),
  }),
  /** No client holds the tab any more; reattach the debugger so it is left as the user had it. */
  Schema.Struct({ type: Schema.Literal("releaseTab"), tabId: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("setTabWatching"),
    tabId: Schema.Number,
    watching: Schema.Boolean,
  }),
  Schema.Struct({ type: Schema.Literal("reloadExtension") }),
]);
export type ServerToExtension = typeof ServerToExtension.Type;

export const ExtensionToServer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    proof: Schema.String,
    nonce: Schema.String,
    version: Schema.optional(Schema.String),
    bundleHash: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("ping"), ts: Schema.optional(Schema.Number) }),
  Schema.Struct({
    type: Schema.Literal("tabs"),
    tabs: Schema.Array(BrowserExtensionTab),
    paused: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({ type: Schema.Literal("tabAdded"), tab: BrowserExtensionTab }),
  Schema.Struct({ type: Schema.Literal("tabUpdated"), tab: BrowserExtensionTab }),
  Schema.Struct({ type: Schema.Literal("tabRemoved"), tabId: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("state"), paused: Schema.Boolean }),
  Schema.Struct({
    type: Schema.Literal("cdpResult"),
    id: Schema.Number,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(ExtensionRpcError),
  }),
  Schema.Struct({
    type: Schema.Literal("cdpEvent"),
    ...CdpTarget,
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("actionResult"),
    id: Schema.Number,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(ExtensionRpcError),
  }),
  Schema.Struct({
    type: Schema.Literal("tabCreated"),
    requestId: Schema.String,
    tabId: Schema.optional(Schema.Number),
    tab: Schema.optional(BrowserExtensionTab),
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("tabsCreated"),
    requestId: Schema.String,
    results: Schema.Array(
      Schema.Struct({
        url: Schema.String,
        tabId: Schema.optional(Schema.Number),
        tab: Schema.optional(BrowserExtensionTab),
        error: Schema.optional(Schema.String),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("tabClosed"),
    requestId: Schema.String,
    closed: Schema.Boolean,
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("tabsClosed"),
    requestId: Schema.String,
    results: Schema.Array(
      Schema.Struct({
        tabId: Schema.Number,
        closed: Schema.Boolean,
        error: Schema.optional(Schema.String),
      }),
    ),
  }),
  Schema.Struct({
    type: Schema.Literal("tabUnshared"),
    requestId: Schema.String,
    unshared: Schema.Boolean,
    error: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("tabActivated"),
    requestId: Schema.String,
    error: Schema.optional(Schema.String),
  }),
]);
export type ExtensionToServer = typeof ExtensionToServer.Type;

export const BrowserExtensionStatus = Schema.Struct({
  paired: Schema.Boolean,
  connected: Schema.Boolean,
  paused: Schema.Boolean,
  tabCount: Schema.Number,
  tabs: Schema.Array(BrowserExtensionTab),
  extensionPath: Schema.NullOr(Schema.String),
  cdpConfigPath: Schema.String,
  bundledVersion: Schema.NullOr(Schema.String),
  connectedVersion: Schema.NullOr(Schema.String),
  updateAvailable: Schema.Boolean,
});
export type BrowserExtensionStatus = typeof BrowserExtensionStatus.Type;

export const WsBrowserExtensionStatusRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.status, {
  payload: Schema.Struct({}),
  success: BrowserExtensionStatus,
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionSubscribeRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.subscribe, {
  payload: Schema.Struct({}),
  success: BrowserExtensionStatus,
  error: EnvironmentAuthorizationError,
  stream: true,
});

export const WsBrowserExtensionPairingCodeRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.pairingCode, {
  payload: Schema.Struct({ rotate: Schema.Boolean }),
  success: Schema.Struct({ code: Schema.String }),
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionRevealFolderRpc = Rpc.make(
  BROWSER_EXTENSION_WS_METHODS.revealExtensionFolder,
  {
    payload: Schema.Struct({}),
    success: Schema.Struct({ path: Schema.NullOr(Schema.String), opened: Schema.Boolean }),
    error: EnvironmentAuthorizationError,
  },
);

export const WsBrowserExtensionReloadExtensionRpc = Rpc.make(
  BROWSER_EXTENSION_WS_METHODS.reloadExtension,
  {
    payload: Schema.Struct({}),
    success: Schema.Struct({ sent: Schema.Boolean }),
    error: EnvironmentAuthorizationError,
  },
);

export const WsBrowserExtensionFocusTabRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.focusTab, {
  payload: Schema.Struct({ tabId: Schema.Number }),
  success: Schema.Struct({ ok: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionCloseTabRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.closeTab, {
  payload: Schema.Struct({ tabId: Schema.Number }),
  success: Schema.Struct({ closed: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionSetPausedRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.setPaused, {
  payload: Schema.Struct({ paused: Schema.Boolean }),
  success: Schema.Struct({ paused: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionUnshareTabRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.unshareTab, {
  payload: Schema.Struct({ tabId: Schema.Number }),
  success: Schema.Struct({ unshared: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionUnpairRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.unpair, {
  payload: Schema.Struct({}),
  success: Schema.Struct({ paired: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});
