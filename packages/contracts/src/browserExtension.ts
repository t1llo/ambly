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
export const AMBLY_TAB_GROUP_TITLE = "Ambly";
export const BROWSER_EXTENSION_PORT_RANGE = { first: 3773, last: 3793 } as const;

/** Close frames the server sends when it drops an authenticated extension; neither should trigger a reconnect loop. */
export const BROWSER_EXTENSION_CLOSE = {
  replaced: { code: 4001, reason: "replaced" },
  revoked: { code: 4002, reason: "revoked" },
} as const;
export type BrowserExtensionClose =
  (typeof BROWSER_EXTENSION_CLOSE)[keyof typeof BROWSER_EXTENSION_CLOSE];

export const BROWSER_EXTENSION_WS_METHODS = {
  status: "browserExtension.status",
  pairingCode: "browserExtension.pairingCode",
} as const;

const BrowserExtensionTab = Schema.Struct({
  tabId: Schema.Number,
  url: Schema.String,
  title: Schema.String,
});
export type BrowserExtensionTab = typeof BrowserExtensionTab.Type;

const CdpTarget = {
  tabId: Schema.Number,
  sessionId: Schema.optional(Schema.String),
};

export const ServerToExtension = Schema.Union([
  Schema.Struct({ type: Schema.Literal("challenge"), nonce: Schema.String }),
  Schema.Struct({ type: Schema.Literal("serverProof"), proof: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("cdp"),
    id: Schema.Number,
    ...CdpTarget,
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("createTab"),
    requestId: Schema.String,
    url: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("closeTab"), tabId: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("activateTab"), tabId: Schema.Number }),
  /** No client holds the tab any more; reattach the debugger so it is left as the user had it. */
  Schema.Struct({ type: Schema.Literal("releaseTab"), tabId: Schema.Number }),
]);
export type ServerToExtension = typeof ServerToExtension.Type;

export const ExtensionToServer = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("hello"),
    proof: Schema.String,
    nonce: Schema.String,
  }),
  Schema.Struct({ type: Schema.Literal("tabs"), tabs: Schema.Array(BrowserExtensionTab) }),
  Schema.Struct({ type: Schema.Literal("tabAdded"), tab: BrowserExtensionTab }),
  Schema.Struct({ type: Schema.Literal("tabUpdated"), tab: BrowserExtensionTab }),
  Schema.Struct({ type: Schema.Literal("tabRemoved"), tabId: Schema.Number }),
  Schema.Struct({
    type: Schema.Literal("cdpResult"),
    id: Schema.Number,
    result: Schema.optional(Schema.Unknown),
    error: Schema.optional(Schema.Struct({ code: Schema.Number, message: Schema.String })),
  }),
  Schema.Struct({
    type: Schema.Literal("cdpEvent"),
    ...CdpTarget,
    method: Schema.String,
    params: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("tabCreated"),
    requestId: Schema.String,
    tabId: Schema.optional(Schema.Number),
    error: Schema.optional(Schema.String),
  }),
]);
export type ExtensionToServer = typeof ExtensionToServer.Type;

const BrowserExtensionStatus = Schema.Struct({
  paired: Schema.Boolean,
  connected: Schema.Boolean,
  tabCount: Schema.Number,
});
export type BrowserExtensionStatus = typeof BrowserExtensionStatus.Type;

export const WsBrowserExtensionStatusRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.status, {
  payload: Schema.Struct({}),
  success: BrowserExtensionStatus,
  error: EnvironmentAuthorizationError,
});

export const WsBrowserExtensionPairingCodeRpc = Rpc.make(BROWSER_EXTENSION_WS_METHODS.pairingCode, {
  payload: Schema.Struct({ rotate: Schema.Boolean }),
  success: Schema.Struct({ code: Schema.String }),
  error: EnvironmentAuthorizationError,
});
