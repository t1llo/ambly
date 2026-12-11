import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { EnvironmentAuthorizationError } from "./auth.ts";
import { IsoDateTime, ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";

const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const PluginId = Schema.String.check(Schema.isPattern(PLUGIN_ID_PATTERN)).pipe(
  Schema.brand("PluginId"),
);
export type PluginId = typeof PluginId.Type;

export const PluginCapability = Schema.Literals([
  "server:events",
  "server:rpc",
  "server:http",
  "server:mcp",
  "server:git-push-gate",
  "server:agent-instructions",
  "server:storage",
  "ui:sidebar",
  "ui:right-panel",
  "ui:chat",
  "ui:timeline",
  "ui:commands",
  "ui:keybindings",
  "ui:routes",
  "ui:settings",
  "ui:browser",
  "ui:styles",
]);
export type PluginCapability = typeof PluginCapability.Type;

export const PluginSettingOption = Schema.Struct({
  value: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
});
export type PluginSettingOption = typeof PluginSettingOption.Type;

export const PluginSettingFieldType = Schema.Literals([
  "boolean",
  "string",
  "textarea",
  "number",
  "select",
  "multiselect",
]);
export type PluginSettingFieldType = typeof PluginSettingFieldType.Type;

export const PluginSettingField = Schema.Struct({
  key: TrimmedNonEmptyString,
  type: PluginSettingFieldType,
  label: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  placeholder: Schema.optionalKey(Schema.String),
  default: Schema.optionalKey(Schema.Unknown),
  options: Schema.optionalKey(Schema.Array(PluginSettingOption)),
  projectOverridable: Schema.optionalKey(Schema.Boolean),
});
export type PluginSettingField = typeof PluginSettingField.Type;

export const PluginScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("global") }),
  Schema.Struct({ kind: Schema.Literal("projects"), projectIds: Schema.Array(ProjectId) }),
]);
export type PluginScope = typeof PluginScope.Type;

export const PluginDefaultScope = Schema.Struct({
  kind: Schema.Literals(["global", "projects"]),
});
export type PluginDefaultScope = typeof PluginDefaultScope.Type;

export const PluginServerEntry = Schema.Struct({
  entry: TrimmedNonEmptyString,
});
export type PluginServerEntry = typeof PluginServerEntry.Type;

export const PluginClientEntry = Schema.Struct({
  entry: TrimmedNonEmptyString,
  styles: Schema.optionalKey(Schema.Array(TrimmedNonEmptyString)),
});
export type PluginClientEntry = typeof PluginClientEntry.Type;

export const PluginManifest = Schema.Struct({
  id: PluginId,
  name: TrimmedNonEmptyString,
  version: TrimmedNonEmptyString,
  description: Schema.optionalKey(Schema.String),
  author: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
  homepage: Schema.optionalKey(Schema.String),
  server: Schema.optionalKey(PluginServerEntry),
  client: Schema.optionalKey(PluginClientEntry),
  defaultScope: Schema.optionalKey(PluginDefaultScope),
  settingsSchema: Schema.optionalKey(Schema.Array(PluginSettingField)),
  capabilities: Schema.optionalKey(Schema.Array(PluginCapability)),
});
export type PluginManifest = typeof PluginManifest.Type;

export const PluginSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local-copy"),
    sourcePath: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("local-link"),
    sourcePath: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("git"),
    url: Schema.String,
    ref: Schema.optionalKey(Schema.String),
    subdir: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("repo-discovered"),
    projectId: ProjectId,
    repoPath: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    builtinId: Schema.String,
  }),
]);
export type PluginSource = typeof PluginSource.Type;

const pluginInstallCommonFields = {
  enable: Schema.optionalKey(Schema.Boolean),
  scope: Schema.optionalKey(PluginScope),
};

export const PluginInstallInput = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("local-copy"),
    sourcePath: TrimmedNonEmptyString,
    ...pluginInstallCommonFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("local-link"),
    sourcePath: TrimmedNonEmptyString,
    ...pluginInstallCommonFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("git"),
    url: TrimmedNonEmptyString,
    ref: Schema.optionalKey(Schema.String),
    subdir: Schema.optionalKey(Schema.String),
    ...pluginInstallCommonFields,
  }),
  Schema.Struct({
    kind: Schema.Literal("builtin"),
    builtinId: TrimmedNonEmptyString,
    ...pluginInstallCommonFields,
  }),
]);
export type PluginInstallInput = typeof PluginInstallInput.Type;

export const PluginRuntimeStatus = Schema.Literals(["active", "inactive", "loading", "error"]);
export type PluginRuntimeStatus = typeof PluginRuntimeStatus.Type;

export const PluginLogLevel = Schema.Literals(["debug", "info", "warn", "error"]);
export type PluginLogLevel = typeof PluginLogLevel.Type;

export const PluginLogEntry = Schema.Struct({
  id: Schema.String,
  pluginId: PluginId,
  timestamp: IsoDateTime,
  level: PluginLogLevel,
  message: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
});
export type PluginLogEntry = typeof PluginLogEntry.Type;

export const PluginDeclarativeBadge = Schema.Struct({
  id: Schema.String,
  targetKind: Schema.Literals(["project", "thread"]),
  targetId: Schema.String,
  label: Schema.String,
  tone: Schema.Literals(["neutral", "info", "success", "warning", "danger"]),
  icon: Schema.optionalKey(Schema.String),
});
export type PluginDeclarativeBadge = typeof PluginDeclarativeBadge.Type;

export const PluginDeclarativeAction = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  description: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
  target: Schema.Literals(["global", "project", "thread"]),
});
export type PluginDeclarativeAction = typeof PluginDeclarativeAction.Type;

export const PluginSettingsValues = Schema.Record(Schema.String, Schema.Unknown);
export type PluginSettingsValues = typeof PluginSettingsValues.Type;

export const PluginRecord = Schema.Struct({
  id: PluginId,
  manifest: PluginManifest,
  source: PluginSource,
  installDir: Schema.String,
  enabled: Schema.Boolean,
  trusted: Schema.Boolean,
  scope: PluginScope,
  status: PluginRuntimeStatus,
  error: Schema.optionalKey(Schema.String),
  revision: Schema.Int,
  clientRevision: Schema.optionalKey(Schema.String),
  hasServer: Schema.Boolean,
  hasClient: Schema.Boolean,
  settings: PluginSettingsValues,
  projectSettings: Schema.Record(Schema.String, PluginSettingsValues),
  registeredMcpTools: Schema.Array(Schema.String),
  registeredPushGates: Schema.Array(Schema.String),
  declarativeActions: Schema.Array(PluginDeclarativeAction),
  declarativeBadges: Schema.Array(PluginDeclarativeBadge),
  installedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PluginRecord = typeof PluginRecord.Type;

export const BuiltinPluginTemplate = Schema.Struct({
  builtinId: Schema.String,
  manifest: PluginManifest,
  installed: Schema.Boolean,
});
export type BuiltinPluginTemplate = typeof BuiltinPluginTemplate.Type;

export const PluginStateSnapshot = Schema.Struct({
  revision: Schema.Int,
  plugins: Schema.Array(PluginRecord),
  builtins: Schema.Array(BuiltinPluginTemplate),
});
export type PluginStateSnapshot = typeof PluginStateSnapshot.Type;

export const PluginEventMessage = Schema.Struct({
  pluginId: PluginId,
  channel: Schema.String,
  payload: Schema.Unknown,
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  timestamp: IsoDateTime,
});
export type PluginEventMessage = typeof PluginEventMessage.Type;

export const PluginStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    snapshot: PluginStateSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("pluginEvent"),
    event: PluginEventMessage,
  }),
  Schema.Struct({
    type: Schema.Literal("log"),
    entry: PluginLogEntry,
  }),
]);
export type PluginStreamEvent = typeof PluginStreamEvent.Type;

export const PluginUpdateConfigInput = Schema.Struct({
  pluginId: PluginId,
  enabled: Schema.optionalKey(Schema.Boolean),
  trusted: Schema.optionalKey(Schema.Boolean),
  scope: Schema.optionalKey(PluginScope),
  settings: Schema.optionalKey(PluginSettingsValues),
  projectId: Schema.optionalKey(ProjectId),
  projectSettings: Schema.optionalKey(PluginSettingsValues),
});
export type PluginUpdateConfigInput = typeof PluginUpdateConfigInput.Type;

export const PluginCallInput = Schema.Struct({
  pluginId: PluginId,
  method: TrimmedNonEmptyString,
  payload: Schema.optionalKey(Schema.Unknown),
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
});
export type PluginCallInput = typeof PluginCallInput.Type;

export const PluginCallResult = Schema.Struct({
  result: Schema.Unknown,
});
export type PluginCallResult = typeof PluginCallResult.Type;

export const PluginRunActionInput = Schema.Struct({
  pluginId: PluginId,
  actionId: TrimmedNonEmptyString,
  projectId: Schema.optionalKey(ProjectId),
  threadId: Schema.optionalKey(ThreadId),
  payload: Schema.optionalKey(Schema.Unknown),
});
export type PluginRunActionInput = typeof PluginRunActionInput.Type;

export const PluginLogsInput = Schema.Struct({
  pluginId: Schema.optionalKey(PluginId),
  limit: Schema.optionalKey(Schema.Int),
});
export type PluginLogsInput = typeof PluginLogsInput.Type;

export const PluginLogsResult = Schema.Struct({
  entries: Schema.Array(PluginLogEntry),
});
export type PluginLogsResult = typeof PluginLogsResult.Type;

export const PluginUninstallInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginUninstallInput = typeof PluginUninstallInput.Type;

export const PluginReloadInput = Schema.Struct({
  pluginId: Schema.optionalKey(PluginId),
});
export type PluginReloadInput = typeof PluginReloadInput.Type;

export const PluginUpdateFromSourceInput = Schema.Struct({
  pluginId: PluginId,
});
export type PluginUpdateFromSourceInput = typeof PluginUpdateFromSourceInput.Type;

export class PluginOperationError extends Schema.TaggedError<PluginOperationError>()(
  "PluginOperationError",
  {
    pluginId: Schema.optionalKey(Schema.String),
    operation: Schema.String,
    detail: Schema.String,
  },
) {
  override get message(): string {
    const subject = this.pluginId ? `plugin "${this.pluginId}"` : "plugins";
    return `Failed to ${this.operation} ${subject}: ${this.detail}`;
  }
}

export const PLUGINS_WS_METHODS = {
  list: "plugins.list",
  subscribe: "plugins.subscribe",
  install: "plugins.install",
  uninstall: "plugins.uninstall",
  updateConfig: "plugins.updateConfig",
  reload: "plugins.reload",
  updateFromSource: "plugins.updateFromSource",
  call: "plugins.call",
  runAction: "plugins.runAction",
  logs: "plugins.logs",
} as const;

const PluginRpcError = Schema.Union([PluginOperationError, EnvironmentAuthorizationError]);

export const WsPluginsListRpc = Rpc.make(PLUGINS_WS_METHODS.list, {
  payload: Schema.Struct({}),
  success: PluginStateSnapshot,
  error: PluginRpcError,
});

export const WsPluginsSubscribeRpc = Rpc.make(PLUGINS_WS_METHODS.subscribe, {
  payload: Schema.Struct({}),
  success: PluginStreamEvent,
  error: PluginRpcError,
  stream: true,
});

export const WsPluginsInstallRpc = Rpc.make(PLUGINS_WS_METHODS.install, {
  payload: PluginInstallInput,
  success: PluginRecord,
  error: PluginRpcError,
});

export const WsPluginsUninstallRpc = Rpc.make(PLUGINS_WS_METHODS.uninstall, {
  payload: PluginUninstallInput,
  success: PluginStateSnapshot,
  error: PluginRpcError,
});

export const WsPluginsUpdateConfigRpc = Rpc.make(PLUGINS_WS_METHODS.updateConfig, {
  payload: PluginUpdateConfigInput,
  success: PluginRecord,
  error: PluginRpcError,
});

export const WsPluginsReloadRpc = Rpc.make(PLUGINS_WS_METHODS.reload, {
  payload: PluginReloadInput,
  success: PluginStateSnapshot,
  error: PluginRpcError,
});

export const WsPluginsUpdateFromSourceRpc = Rpc.make(PLUGINS_WS_METHODS.updateFromSource, {
  payload: PluginUpdateFromSourceInput,
  success: PluginRecord,
  error: PluginRpcError,
});

export const WsPluginsCallRpc = Rpc.make(PLUGINS_WS_METHODS.call, {
  payload: PluginCallInput,
  success: PluginCallResult,
  error: PluginRpcError,
});

export const WsPluginsRunActionRpc = Rpc.make(PLUGINS_WS_METHODS.runAction, {
  payload: PluginRunActionInput,
  success: PluginCallResult,
  error: PluginRpcError,
});

export const WsPluginsLogsRpc = Rpc.make(PLUGINS_WS_METHODS.logs, {
  payload: PluginLogsInput,
  success: PluginLogsResult,
  error: PluginRpcError,
});

export function isPluginActiveForProject(
  plugin: Pick<PluginRecord, "enabled" | "scope">,
  projectId: ProjectId | null | undefined,
): boolean {
  if (!plugin.enabled) return false;
  if (plugin.scope.kind === "global") return true;
  if (projectId == null) return false;
  return plugin.scope.projectIds.includes(projectId);
}

export function resolvePluginEffectiveSettings(
  plugin: Pick<PluginRecord, "manifest" | "settings" | "projectSettings">,
  projectId?: ProjectId | null,
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const field of plugin.manifest.settingsSchema ?? []) {
    if (field.default !== undefined) {
      resolved[field.key] = field.default;
    }
  }
  for (const [key, value] of Object.entries(plugin.settings)) {
    if (value !== undefined) {
      resolved[key] = value;
    }
  }
  if (projectId != null && Object.hasOwn(plugin.projectSettings, projectId)) {
    const overrides = plugin.projectSettings[projectId];
    if (overrides !== undefined) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) {
          resolved[key] = value;
        }
      }
    }
  }
  return resolved;
}
