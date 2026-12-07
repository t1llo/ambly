import * as Schema from "effect/Schema";
import * as Rpc from "effect/rpc/Rpc";

import { EnvironmentAuthorizationError } from "./auth.ts";

/** Ambly fork: a feature-usage counter kept in a local file. Nothing here leaves the machine. */
export const AMBLY_USAGE_WS_METHODS = {
  record: "ambly.usage.record",
  status: "ambly.usage.status",
  update: "ambly.usage.update",
} as const;

export const AMBLY_USAGE_MAX_BATCH = 100;
export const AMBLY_USAGE_MAX_KEY_LENGTH = 96;
/** `ui:<entry point>:<name>`, e.g. `ui:palette:chat.new`. Closed names only, never ids or text. */
export const AMBLY_USAGE_KEY_PATTERN = /^ui:[a-z][a-z0-9-]*:[A-Za-z0-9_.:-]+$/;

/** Settings pages listed in the usage catalog; the web client checks this against its routes. */
export const AMBLY_USAGE_SETTINGS_SECTIONS = [
  "about",
  "access",
  "appearance",
  "archived",
  "browser",
  "chat",
  "connections",
  "devices",
  "diagnostics",
  "diffs",
  "general",
  "keybindings",
  "labs",
  "maintenance",
  "open-source-licenses",
  "projects",
  "providers",
  "scheduled-tasks",
  "secrets",
  "snap-shot",
  "source-control",
  "threads",
  "tools",
  "voice",
  "worktrees",
] as const;

const AmblyUsageKey = Schema.String.check(
  Schema.isMaxLength(AMBLY_USAGE_MAX_KEY_LENGTH),
  Schema.isPattern(AMBLY_USAGE_KEY_PATTERN),
);

const AmblyUsageRecordInput = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      key: AmblyUsageKey,
      count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_000 })),
    }),
  ).check(Schema.isMaxLength(AMBLY_USAGE_MAX_BATCH)),
});
export type AmblyUsageRecordInput = typeof AmblyUsageRecordInput.Type;

const AmblyUsageStatus = Schema.Struct({
  enabled: Schema.Boolean,
  usagePath: Schema.String,
  catalogPath: Schema.String,
});
export type AmblyUsageStatus = typeof AmblyUsageStatus.Type;

const AmblyUsageUpdateInput = Schema.Struct({
  enabled: Schema.optional(Schema.Boolean),
  reset: Schema.optional(Schema.Boolean),
});
export type AmblyUsageUpdateInput = typeof AmblyUsageUpdateInput.Type;

export const WsAmblyUsageRecordRpc = Rpc.make(AMBLY_USAGE_WS_METHODS.record, {
  payload: AmblyUsageRecordInput,
  success: Schema.Struct({ enabled: Schema.Boolean }),
  error: EnvironmentAuthorizationError,
});

export const WsAmblyUsageStatusRpc = Rpc.make(AMBLY_USAGE_WS_METHODS.status, {
  payload: Schema.Struct({}),
  success: AmblyUsageStatus,
  error: EnvironmentAuthorizationError,
});

export const WsAmblyUsageUpdateRpc = Rpc.make(AMBLY_USAGE_WS_METHODS.update, {
  payload: AmblyUsageUpdateInput,
  success: AmblyUsageStatus,
  error: EnvironmentAuthorizationError,
});
