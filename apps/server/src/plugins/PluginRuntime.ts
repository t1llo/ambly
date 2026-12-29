// oxlint-disable-next-line effecttsgo/node-builtin-import -- CommonJS cache invalidation needs synchronous realpath in the import tick.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeURL from "node:url";

import {
  CommandId,
  MessageId,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type BuiltinPluginTemplate,
  isPluginActiveForProject,
  type PluginCallInput,
  type PluginCallResult,
  type PluginDeclarativeAction,
  type PluginDeclarativeBadge,
  type PluginEventMessage,
  type PluginId,
  type PluginInstallInput,
  type PluginLogEntry,
  type PluginLogLevel,
  type PluginLogsInput,
  type PluginLogsResult,
  type PluginManifest,
  PluginOperationError,
  type PluginRecord,
  type PluginReloadInput,
  type PluginRunActionInput,
  type PluginRuntimeStatus,
  type PluginScope,
  type PluginStateSnapshot,
  type PluginStreamEvent,
  type PluginUninstallInput,
  type PluginUpdateConfigInput,
  type PluginUpdateFromSourceInput,
  resolvePluginEffectiveSettings,
} from "@t3tools/contracts/plugins";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts/providerPolicy";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { watchDirectoryPath } from "../watchDirectoryReplacements.ts";
import * as BuiltinPlugins from "./BuiltinPlugins.ts";
import * as PluginDiscovery from "./PluginDiscovery.ts";
import * as PluginPushGate from "./PluginPushGate.ts";
import * as PluginStore from "./PluginStore.ts";

const MODULE_LOAD_TIMEOUT_MS = 15_000;
const MODULE_DEACTIVATE_TIMEOUT_MS = 5_000;
const GIT_COMMAND_TIMEOUT = "60 seconds";
const WATCH_DEBOUNCE = "300 millis";
const PLUGIN_LOAD_QUERY_PATTERN = /\?load=\d+$/;

let pluginLoadCounter = 0;
let registeredPluginHooks: NodeModule.ModuleHooks | undefined;
const pluginRequire = NodeModule.createRequire(import.meta.url);

const ensurePluginReloadHooks = (): void => {
  registeredPluginHooks ??= NodeModule.registerHooks({
    resolve(specifier, context, next) {
      const query = context.parentURL?.startsWith("file:")
        ? PLUGIN_LOAD_QUERY_PATTERN.exec(context.parentURL)?.[0]
        : undefined;
      const resolved = next(specifier, context);
      if (
        query === undefined ||
        !resolved.url.startsWith("file:") ||
        resolved.url.includes("?") ||
        resolved.url.includes("/node_modules/")
      ) {
        return resolved;
      }
      return { ...resolved, url: resolved.url + query };
    },
  });
};

const toJsonSafe = (value: unknown, seen = new Set<object>()): unknown => {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: value.message };
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => toJsonSafe(item, seen));
    seen.delete(value);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = toJsonSafe(entry, seen);
  }
  seen.delete(value);
  return out;
};

const forgetCommonJsCache = (filePath: string): void => {
  delete pluginRequire.cache[filePath];
  try {
    delete pluginRequire.cache[NodeFS.realpathSync(filePath)];
  } catch {
    // File may already be deleted; nothing cached under its real path.
  }
};

const withinTimeout = <A>(work: Promise<A>, ms: number, label: string): Promise<A> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    // oxlint-disable-next-line effecttsgo/global-timers -- external module import timeout uses wall clock.
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms.`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
};

const formatUnknownError = (error: unknown): string => {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return "Unknown plugin error.";
};

const mimeTypeForAsset = (filePath: string): string => {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".mjs") || lower.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json") || lower.endsWith(".map")) return "application/json; charset=utf-8";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".woff2")) return "font/woff2";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  return "application/octet-stream";
};

const normalizeSubPath = (rawPath: string): string => {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed === "/") return "/";
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withLeading.length > 1 && withLeading.endsWith("/")
    ? withLeading.slice(0, -1)
    : withLeading;
};

const matchRoutePattern = (pattern: string, actualPath: string): Record<string, string> | null => {
  const normPattern = normalizeSubPath(pattern);
  const normPath = normalizeSubPath(actualPath);
  if (normPattern === "/*" || normPattern === "*") {
    return { "*": normPath.slice(1) };
  }
  const patternParts = normPattern === "/" ? [] : normPattern.slice(1).split("/");
  const pathParts = normPath === "/" ? [] : normPath.slice(1).split("/");
  const params: Record<string, string> = {};

  for (let i = 0; i < patternParts.length; i += 1) {
    const pPart = patternParts[i];
    if (pPart === "*") {
      params["*"] = pathParts.slice(i).join("/");
      return params;
    }
    const actualPart = pathParts[i];
    if (actualPart === undefined) return null;
    if (pPart !== undefined && pPart.startsWith(":")) {
      params[pPart.slice(1)] = actualPart;
      continue;
    }
    if (pPart !== actualPart) return null;
  }

  return pathParts.length === patternParts.length ? params : null;
};

export interface PluginRpcContext {
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
}

export interface PluginHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
  readonly projectId?: ProjectId | undefined;
}

export interface PluginHttpResponse {
  readonly status?: number | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

export interface PluginMcpToolContext {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly cwd: string;
}

export interface PluginMcpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly handler: (
    args: Record<string, unknown>,
    ctx: PluginMcpToolContext,
  ) => unknown | Promise<unknown>;
}

export interface PluginMcpToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface PluginInstructionContext {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly cwd: string;
}

export type PluginInstructionsProvider = (
  ctx: PluginInstructionContext,
) => string | null | undefined | Promise<string | null | undefined>;

export interface PluginResolvedInstruction {
  readonly pluginId: PluginId;
  readonly title?: string | undefined;
  readonly text: string;
}

export interface PluginLaunchThreadInput {
  readonly projectId: ProjectId;
  readonly title?: string | undefined;
  readonly prompt?: string | undefined;
  readonly modelSelection?: ModelSelection | undefined;
  readonly runtimeMode?: RuntimeMode | undefined;
  readonly interactionMode?: ProviderInteractionMode | undefined;
  readonly workspaceStrategy?: ThreadLaunchService.ThreadLaunchWorkspaceStrategy | undefined;
}

export interface PluginSendMessageInput {
  readonly threadId: ThreadId;
  readonly projectId?: ProjectId | undefined;
  readonly text: string;
  readonly mode?: ThreadManagementService.ThreadManagementSendMode | undefined;
  readonly modelSelection?: ModelSelection | undefined;
}

export interface PluginActionContext {
  readonly projectId?: ProjectId | undefined;
  readonly threadId?: ThreadId | undefined;
  readonly payload?: unknown;
}

export interface ServerPluginHost {
  readonly pluginId: PluginId;
  readonly pluginDir: string;
  readonly manifest: PluginManifest;
  readonly log: {
    readonly debug: (message: string, data?: unknown) => void;
    readonly info: (message: string, data?: unknown) => void;
    readonly warn: (message: string, data?: unknown) => void;
    readonly error: (message: string, data?: unknown) => void;
  };
  readonly getSettings: (projectId?: ProjectId | null) => Record<string, unknown>;
  readonly onSettingsChange: (
    callback: (settings: Record<string, unknown>, projectId?: ProjectId) => void,
  ) => () => void;
  readonly isActiveForProject: (projectId: ProjectId | null | undefined) => boolean;
  readonly getActiveProjectIds: () => ReadonlyArray<ProjectId> | "all";
  readonly storage: {
    readonly get: <T = unknown>(key: string, scopeKey?: string) => Promise<T | undefined>;
    readonly set: (key: string, value: unknown, scopeKey?: string) => Promise<void>;
    readonly delete: (key: string, scopeKey?: string) => Promise<void>;
    readonly list: (
      prefix?: string,
      scopeKey?: string,
    ) => Promise<ReadonlyArray<PluginStore.PluginKvEntry>>;
  };
  readonly rpc: {
    readonly handle: (
      method: string,
      handler: (payload: unknown, ctx: PluginRpcContext) => unknown | Promise<unknown>,
    ) => () => void;
  };
  readonly events: {
    readonly emit: (
      channel: string,
      payload: unknown,
      target?: {
        readonly projectId?: ProjectId | undefined;
        readonly threadId?: ThreadId | undefined;
      },
    ) => void;
  };
  readonly http: {
    readonly route: (
      method: string,
      subPath: string,
      handler: (req: PluginHttpRequest) => PluginHttpResponse | Promise<PluginHttpResponse>,
    ) => () => void;
  };
  readonly orchestration: {
    readonly subscribe: (
      filter: {
        readonly eventTypes?: ReadonlyArray<string> | undefined;
        readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
      },
      handler: (event: unknown) => void | Promise<void>,
    ) => () => void;
    readonly listProjects: () => Promise<ReadonlyArray<ProjectStore.ProjectRow>>;
    readonly getProject: (projectId: ProjectId) => Promise<ProjectStore.ProjectRow | null>;
    readonly listThreads: (
      projectId?: ProjectId,
    ) => Promise<ReadonlyArray<ProjectionStore.ActiveThreadListEntry>>;
    readonly getThread: (threadId: ThreadId) => Promise<unknown | null>;
    readonly launchThread: (input: PluginLaunchThreadInput) => Promise<unknown>;
    readonly sendMessage: (input: PluginSendMessageInput) => Promise<unknown>;
    readonly interruptThread: (
      threadId: ThreadId,
      options?: {
        readonly projectId?: ProjectId | undefined;
        readonly reason?: string | undefined;
      },
    ) => Promise<unknown>;
  };
  readonly mcp: {
    readonly registerTool: (tool: PluginMcpToolDefinition) => () => void;
  };
  readonly agent: {
    readonly registerInstructions: (provider: PluginInstructionsProvider) => () => void;
  };
  readonly git: {
    readonly registerPushGate: (
      gateId: string,
      handler: PluginPushGate.PushGateHandler,
    ) => () => void;
    readonly installPrePushHook: (cwd: string) => Promise<PluginPushGate.PrePushHookStatus>;
    readonly uninstallPrePushHook: (cwd: string) => Promise<PluginPushGate.PrePushHookStatus>;
    readonly getPrePushHookStatus: (cwd: string) => Promise<PluginPushGate.PrePushHookStatus>;
    readonly runGit: (
      cwd: string,
      args: ReadonlyArray<string>,
    ) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }>;
  };
  readonly ui: {
    readonly setBadge: (badge: PluginDeclarativeBadge) => void;
    readonly removeBadge: (badgeId: string) => void;
    readonly registerAction: (
      action: PluginDeclarativeAction,
      handler: (ctx: PluginActionContext) => unknown | Promise<unknown>,
    ) => () => void;
  };
  readonly env: {
    readonly baseDir: string;
    readonly stateDir: string;
    readonly pluginsDir: string;
    readonly serverBaseUrl: string;
  };
}

interface LoadedPluginModule {
  readonly activate?: (host: ServerPluginHost) => unknown;
  readonly deactivate?: () => unknown;
  readonly default?: {
    readonly activate?: (host: ServerPluginHost) => unknown;
    readonly deactivate?: () => unknown;
  };
}

interface RegisteredHttpRoute {
  readonly method: string;
  readonly subPath: string;
  readonly handler: (req: PluginHttpRequest) => PluginHttpResponse | Promise<PluginHttpResponse>;
}

interface RegisteredActionEntry {
  readonly action: PluginDeclarativeAction;
  readonly handler: (ctx: PluginActionContext) => unknown | Promise<unknown>;
}

interface ActivePluginInstance {
  readonly deactivateModule?: (() => unknown) | undefined;
  readonly disposers: Array<() => void | Promise<void>>;
  readonly rpcHandlers: Map<
    string,
    (payload: unknown, ctx: PluginRpcContext) => unknown | Promise<unknown>
  >;
  readonly httpRoutes: Array<RegisteredHttpRoute>;
  readonly mcpTools: Map<string, PluginMcpToolDefinition>;
  readonly instructionProviders: Array<PluginInstructionsProvider>;
  readonly settingsListeners: Array<
    (settings: Record<string, unknown>, projectId?: ProjectId) => void
  >;
  readonly declarativeBadges: Map<string, PluginDeclarativeBadge>;
  readonly declarativeActions: Map<string, RegisteredActionEntry>;
}

interface ManagedPluginState {
  persisted: PluginStore.PluginPersistedEntry;
  manifest: PluginManifest;
  clientRevision: string | undefined;
  revision: number;
  status: PluginRuntimeStatus;
  error: string | undefined;
  active: ActivePluginInstance | undefined;
}

const makeEmptyActiveInstance = (): ActivePluginInstance => ({
  disposers: [],
  rpcHandlers: new Map(),
  httpRoutes: [],
  mcpTools: new Map(),
  instructionProviders: [],
  settingsListeners: [],
  declarativeBadges: new Map(),
  declarativeActions: new Map(),
});

const defaultScopeForManifest = (manifest: PluginManifest): PluginScope =>
  manifest.defaultScope?.kind === "projects"
    ? { kind: "projects", projectIds: [] }
    : { kind: "global" };

const fallbackManifest = (id: PluginId): PluginManifest => ({
  id,
  name: id,
  version: "0.0.0",
});

const getServerBaseUrl = (
  httpServerOpt: Option.Option<HttpServer.HttpServer["Service"]>,
  configPort: number,
): string => {
  if (Option.isSome(httpServerOpt) && NetAddress.isInetAddress(httpServerOpt.value.address)) {
    const addr = httpServerOpt.value.address;
    const host = NetAddress.isUnspecified(addr.address)
      ? "127.0.0.1"
      : NetAddress.formatUrlHostString(NetAddress.formatIp(addr.address));
    return `http://${host}:${addr.port}`;
  }
  return `http://127.0.0.1:${configPort > 0 ? configPort : 3773}`;
};

interface HostBridgeDeps {
  readonly runPromise: <A, E>(effect: Effect.Effect<A, E, never>) => Promise<A>;
  readonly runFork: <A, E>(effect: Effect.Effect<A, E, never>) => Fiber.Fiber<A, E>;
  readonly getState: (pluginId: PluginId) => ManagedPluginState | undefined;
  readonly isActiveForProjectNow: (
    pluginId: PluginId,
    projectId: ProjectId | null | undefined,
  ) => boolean;
  readonly publishSnapshotAsync: () => void;
  readonly emitLog: (
    pluginId: PluginId,
    level: PluginLogLevel,
    message: string,
    data?: unknown,
  ) => void;
  readonly emitEvent: (
    pluginId: PluginId,
    channel: string,
    payload: unknown,
    target?: {
      readonly projectId?: ProjectId | undefined;
      readonly threadId?: ThreadId | undefined;
    },
  ) => void;
  readonly pluginStore: PluginStore.PluginStore["Service"];
  readonly pluginPushGate: PluginPushGate.PluginPushGate["Service"];
  readonly projectStoreOpt: Option.Option<ProjectStore.ProjectStoreV2["Service"]>;
  readonly projectionStoreOpt: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  readonly eventSinkOpt: Option.Option<EventSink.EventSinkV2["Service"]>;
  readonly getThreadLaunchOpt: () => Option.Option<
    ThreadLaunchService.ThreadLaunchService["Service"]
  >;
  readonly getThreadMgmtOpt: () => Option.Option<
    ThreadManagementService.ThreadManagementService["Service"]
  >;
  readonly random: SecureRandom.SecureRandom["Service"];
  readonly runGitEffect: (
    cwd: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  }>;
  readonly env: ServerPluginHost["env"];
}

const buildServerPluginHost = (
  pluginId: PluginId,
  pluginDir: string,
  manifest: PluginManifest,
  instance: ActivePluginInstance,
  deps: HostBridgeDeps,
): ServerPluginHost => {
  const trackDisposer = (dispose: () => void | Promise<void>): (() => void) => {
    let disposed = false;
    const wrapped = () => {
      if (disposed) return;
      disposed = true;
      const idx = instance.disposers.indexOf(wrapped);
      if (idx >= 0) instance.disposers.splice(idx, 1);
      return dispose();
    };
    instance.disposers.push(wrapped);
    return () => {
      void wrapped();
    };
  };

  const getEffectiveSettings = (projectId?: ProjectId | null): Record<string, unknown> => {
    const state = deps.getState(pluginId);
    if (state === undefined) return {};
    return resolvePluginEffectiveSettings(
      {
        manifest: state.manifest,
        settings: state.persisted.settings,
        projectSettings: state.persisted.projectSettings,
      },
      projectId,
    );
  };

  return {
    pluginId,
    pluginDir,
    manifest,
    log: {
      debug: (message, data) => deps.emitLog(pluginId, "debug", message, data),
      info: (message, data) => deps.emitLog(pluginId, "info", message, data),
      warn: (message, data) => deps.emitLog(pluginId, "warn", message, data),
      error: (message, data) => deps.emitLog(pluginId, "error", message, data),
    },
    getSettings: getEffectiveSettings,
    onSettingsChange: (callback) => {
      instance.settingsListeners.push(callback);
      return trackDisposer(() => {
        const idx = instance.settingsListeners.indexOf(callback);
        if (idx >= 0) instance.settingsListeners.splice(idx, 1);
      });
    },
    isActiveForProject: (projectId) => deps.isActiveForProjectNow(pluginId, projectId),
    getActiveProjectIds: () => {
      const state = deps.getState(pluginId);
      if (state === undefined || !state.persisted.enabled || !state.persisted.trusted) {
        return [];
      }
      return state.persisted.scope.kind === "global"
        ? "all"
        : [...state.persisted.scope.projectIds];
    },
    storage: {
      get: <T = unknown>(key: string, scopeKey = "global") =>
        deps.runPromise(
          deps.pluginStore
            .kvGet(pluginId, scopeKey, key)
            .pipe(Effect.map((opt) => Option.getOrUndefined(opt) as T | undefined)),
        ),
      set: (key, value, scopeKey = "global") =>
        deps.runPromise(deps.pluginStore.kvSet(pluginId, scopeKey, key, value)),
      delete: (key, scopeKey = "global") =>
        deps.runPromise(deps.pluginStore.kvDelete(pluginId, scopeKey, key)),
      list: (prefix, scopeKey = "global") =>
        deps.runPromise(deps.pluginStore.kvList(pluginId, scopeKey, prefix)),
    },
    rpc: {
      handle: (method, handler) => {
        instance.rpcHandlers.set(method, handler);
        return trackDisposer(() => {
          if (instance.rpcHandlers.get(method) === handler) {
            instance.rpcHandlers.delete(method);
          }
        });
      },
    },
    events: {
      emit: (channel, payload, target) => deps.emitEvent(pluginId, channel, payload, target),
    },
    http: {
      route: (method, subPath, handler) => {
        const route: RegisteredHttpRoute = {
          method: method.toUpperCase(),
          subPath: normalizeSubPath(subPath),
          handler,
        };
        instance.httpRoutes.push(route);
        return trackDisposer(() => {
          const idx = instance.httpRoutes.indexOf(route);
          if (idx >= 0) instance.httpRoutes.splice(idx, 1);
        });
      },
    },
    orchestration: {
      subscribe: (filter, handler) => {
        if (Option.isNone(deps.eventSinkOpt)) {
          return () => {};
        }
        const eventSink = deps.eventSinkOpt.value;
        const eventTypeSet =
          filter.eventTypes !== undefined && filter.eventTypes.length > 0
            ? new Set(filter.eventTypes)
            : undefined;
        const projectIdSet =
          filter.projectIds !== undefined && filter.projectIds.length > 0
            ? new Set(filter.projectIds)
            : undefined;
        const threadProjectCache = new Map<ThreadId, ProjectId>();

        const fiber = deps.runFork(
          Effect.gen(function* () {
            const latestSeq = yield* eventSink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
            yield* eventSink.stream({ afterSequence: latestSeq }).pipe(
              Stream.runForEach((stored) =>
                Effect.gen(function* () {
                  const domainEvent = stored.event;
                  if (eventTypeSet !== undefined && !eventTypeSet.has(domainEvent.type)) {
                    return;
                  }
                  let eventProjectId: ProjectId | undefined;
                  if (domainEvent.type === "thread.created") {
                    eventProjectId = domainEvent.payload.projectId;
                    threadProjectCache.set(domainEvent.threadId, eventProjectId);
                  } else {
                    eventProjectId = threadProjectCache.get(domainEvent.threadId);
                    if (eventProjectId === undefined && Option.isSome(deps.projectionStoreOpt)) {
                      const thread = yield* deps.projectionStoreOpt.value
                        .findThread(domainEvent.threadId)
                        .pipe(Effect.orElseSucceed(() => null));
                      if (thread !== null) {
                        eventProjectId = thread.projectId;
                        threadProjectCache.set(domainEvent.threadId, thread.projectId);
                      }
                    }
                  }
                  if (!deps.isActiveForProjectNow(pluginId, eventProjectId)) {
                    return;
                  }
                  if (
                    projectIdSet !== undefined &&
                    (eventProjectId === undefined || !projectIdSet.has(eventProjectId))
                  ) {
                    return;
                  }
                  yield* Effect.tryPromise({
                    try: () => Promise.resolve(handler(domainEvent)),
                    catch: (cause) =>
                      new PluginOperationError({
                        pluginId,
                        operation: "orchestrationEvent",
                        detail: formatUnknownError(cause),
                      }),
                  }).pipe(
                    Effect.catch((error) =>
                      Effect.sync(() => {
                        deps.emitLog(
                          pluginId,
                          "error",
                          `Orchestration subscriber error: ${error.detail}`,
                        );
                      }),
                    ),
                  );
                }),
              ),
              Effect.catch((error) =>
                Effect.sync(() => {
                  deps.emitLog(
                    pluginId,
                    "warn",
                    `Orchestration stream stopped: ${formatUnknownError(error)}`,
                  );
                }),
              ),
            );
          }),
        );

        return trackDisposer(() => {
          void deps.runFork(Fiber.interrupt(fiber));
        });
      },
      listProjects: () =>
        deps.runPromise(
          Effect.gen(function* () {
            if (Option.isNone(deps.projectStoreOpt)) return [];
            const projects = yield* deps.projectStoreOpt.value
              .list()
              .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectStore.ProjectRow>));
            return projects.filter((project) =>
              deps.isActiveForProjectNow(pluginId, project.projectId),
            );
          }),
        ),
      getProject: (projectId) =>
        deps.runPromise(
          Effect.gen(function* () {
            if (
              Option.isNone(deps.projectStoreOpt) ||
              !deps.isActiveForProjectNow(pluginId, projectId)
            ) {
              return null;
            }
            const project = yield* deps.projectStoreOpt.value
              .get(projectId)
              .pipe(Effect.orElseSucceed(() => Option.none<ProjectStore.ProjectRow>()));
            return Option.getOrNull(project);
          }),
        ),
      listThreads: (projectId) =>
        deps.runPromise(
          Effect.gen(function* () {
            if (Option.isNone(deps.projectionStoreOpt)) return [];
            if (projectId !== undefined && !deps.isActiveForProjectNow(pluginId, projectId)) {
              return [];
            }
            const threads = yield* deps.projectionStoreOpt.value
              .listActiveThreads(projectId)
              .pipe(
                Effect.orElseSucceed(
                  () => [] as ReadonlyArray<ProjectionStore.ActiveThreadListEntry>,
                ),
              );
            return threads.filter((thread) =>
              deps.isActiveForProjectNow(pluginId, thread.projectId),
            );
          }),
        ),
      getThread: (threadId) =>
        deps.runPromise(
          Effect.gen(function* () {
            if (Option.isNone(deps.projectionStoreOpt)) return null;
            const thread = yield* deps.projectionStoreOpt.value
              .findThread(threadId)
              .pipe(Effect.orElseSucceed(() => null));
            if (thread === null || !deps.isActiveForProjectNow(pluginId, thread.projectId)) {
              return null;
            }
            return thread;
          }),
        ),
      launchThread: (input) =>
        deps.runPromise(
          Effect.gen(function* () {
            const threadLaunchOpt = deps.getThreadLaunchOpt();
            if (Option.isNone(threadLaunchOpt)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "launchThread",
                detail: "Thread launch service is not available.",
              });
            }
            if (!deps.isActiveForProjectNow(pluginId, input.projectId)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "launchThread",
                detail: "Plugin is not active for the target project.",
              });
            }
            let modelSelection = input.modelSelection;
            if (modelSelection === undefined && Option.isSome(deps.projectStoreOpt)) {
              const project = yield* deps.projectStoreOpt.value
                .get(input.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none<ProjectStore.ProjectRow>()));
              if (Option.isSome(project) && project.value.defaultModelSelection !== null) {
                modelSelection = project.value.defaultModelSelection;
              }
            }
            if (modelSelection === undefined) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "launchThread",
                detail: "A modelSelection is required when the project has no default model.",
              });
            }
            const commandId = CommandId.make(yield* deps.random.uuidV4());
            const messageId = MessageId.make(yield* deps.random.uuidV4());
            return yield* threadLaunchOpt.value
              .launch({
                commandId,
                projectId: input.projectId,
                title: input.title ?? `${manifest.name} task`,
                modelSelection,
                runtimeMode: input.runtimeMode ?? DEFAULT_RUNTIME_MODE,
                interactionMode: input.interactionMode ?? DEFAULT_PROVIDER_INTERACTION_MODE,
                workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
                ...(input.prompt === undefined
                  ? {}
                  : {
                      initialMessage: {
                        messageId,
                        text: input.prompt,
                        attachments: [],
                      },
                    }),
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new PluginOperationError({
                      pluginId,
                      operation: "launchThread",
                      detail: cause.message,
                    }),
                ),
              );
          }),
        ),
      sendMessage: (input) =>
        deps.runPromise(
          Effect.gen(function* () {
            const threadMgmtOpt = deps.getThreadMgmtOpt();
            if (Option.isNone(threadMgmtOpt)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "sendMessage",
                detail: "Thread management service is not available.",
              });
            }
            let projectId = input.projectId;
            if (projectId === undefined && Option.isSome(deps.projectionStoreOpt)) {
              const thread = yield* deps.projectionStoreOpt.value
                .findThread(input.threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (thread !== null) {
                projectId = thread.projectId;
              }
            }
            if (projectId === undefined || !deps.isActiveForProjectNow(pluginId, projectId)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "sendMessage",
                detail: "Plugin is not active for the target thread's project.",
              });
            }
            const commandId = CommandId.make(yield* deps.random.uuidV4());
            const messageId = MessageId.make(yield* deps.random.uuidV4());
            return yield* threadMgmtOpt.value
              .sendToThread({
                projectId,
                commandId,
                threadId: input.threadId,
                messageId,
                text: input.text,
                attachments: [],
                ...(input.modelSelection === undefined
                  ? {}
                  : { modelSelection: input.modelSelection }),
                mode: input.mode ?? "auto",
                createdBy: "system",
                creationSource: "server",
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new PluginOperationError({
                      pluginId,
                      operation: "sendMessage",
                      detail: cause.message,
                    }),
                ),
              );
          }),
        ),
      interruptThread: (threadId, options) =>
        deps.runPromise(
          Effect.gen(function* () {
            const threadMgmtOpt = deps.getThreadMgmtOpt();
            if (Option.isNone(threadMgmtOpt)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "interruptThread",
                detail: "Thread management service is not available.",
              });
            }
            let projectId = options?.projectId;
            if (projectId === undefined && Option.isSome(deps.projectionStoreOpt)) {
              const thread = yield* deps.projectionStoreOpt.value
                .findThread(threadId)
                .pipe(Effect.orElseSucceed(() => null));
              if (thread !== null) {
                projectId = thread.projectId;
              }
            }
            if (projectId === undefined || !deps.isActiveForProjectNow(pluginId, projectId)) {
              return yield* new PluginOperationError({
                pluginId,
                operation: "interruptThread",
                detail: "Plugin is not active for the target thread's project.",
              });
            }
            const commandId = CommandId.make(yield* deps.random.uuidV4());
            return yield* threadMgmtOpt.value
              .interruptThread({
                projectId,
                commandId,
                threadId,
                ...(options?.reason === undefined ? {} : { reason: options.reason }),
              })
              .pipe(
                Effect.mapError(
                  (cause) =>
                    new PluginOperationError({
                      pluginId,
                      operation: "interruptThread",
                      detail: cause.message,
                    }),
                ),
              );
          }),
        ),
    },
    mcp: {
      registerTool: (tool) => {
        instance.mcpTools.set(tool.name, tool);
        deps.publishSnapshotAsync();
        return trackDisposer(() => {
          if (instance.mcpTools.get(tool.name) === tool) {
            instance.mcpTools.delete(tool.name);
            deps.publishSnapshotAsync();
          }
        });
      },
    },
    agent: {
      registerInstructions: (provider) => {
        instance.instructionProviders.push(provider);
        return trackDisposer(() => {
          const idx = instance.instructionProviders.indexOf(provider);
          if (idx >= 0) instance.instructionProviders.splice(idx, 1);
        });
      },
    },
    git: {
      registerPushGate: (gateId, handler) => {
        const unregister = deps.pluginPushGate.registerGate(
          pluginId,
          gateId,
          handler,
          (projectId) => deps.isActiveForProjectNow(pluginId, projectId),
        );
        deps.publishSnapshotAsync();
        return trackDisposer(() => {
          unregister();
          deps.publishSnapshotAsync();
        });
      },
      installPrePushHook: (cwd) =>
        deps.runPromise(deps.pluginPushGate.installPrePushHook(cwd, deps.env.serverBaseUrl)),
      uninstallPrePushHook: (cwd) => deps.runPromise(deps.pluginPushGate.uninstallPrePushHook(cwd)),
      getPrePushHookStatus: (cwd) => deps.runPromise(deps.pluginPushGate.getPrePushHookStatus(cwd)),
      runGit: (cwd, args) => deps.runPromise(deps.runGitEffect(cwd, args)),
    },
    ui: {
      setBadge: (badge) => {
        instance.declarativeBadges.set(badge.id, badge);
        deps.publishSnapshotAsync();
      },
      removeBadge: (badgeId) => {
        if (instance.declarativeBadges.delete(badgeId)) {
          deps.publishSnapshotAsync();
        }
      },
      registerAction: (action, handler) => {
        const entry: RegisteredActionEntry = { action, handler };
        instance.declarativeActions.set(action.id, entry);
        deps.publishSnapshotAsync();
        return trackDisposer(() => {
          if (instance.declarativeActions.get(action.id) === entry) {
            instance.declarativeActions.delete(action.id);
            deps.publishSnapshotAsync();
          }
        });
      },
    },
    env: deps.env,
  };
};

export interface PluginAssetResolution {
  readonly filePath: string;
  readonly contentType: string;
  readonly revision: string;
}

export interface PluginHttpDispatchResult {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body: unknown;
}

export class PluginRuntime extends Context.Service<
  PluginRuntime,
  {
    readonly list: Effect.Effect<PluginStateSnapshot>;
    readonly subscribe: Stream.Stream<PluginStreamEvent>;
    readonly install: (
      input: PluginInstallInput,
    ) => Effect.Effect<PluginRecord, PluginOperationError>;
    readonly uninstall: (
      input: PluginUninstallInput,
    ) => Effect.Effect<PluginStateSnapshot, PluginOperationError>;
    readonly updateConfig: (
      input: PluginUpdateConfigInput,
    ) => Effect.Effect<PluginRecord, PluginOperationError>;
    readonly reload: (
      input: PluginReloadInput,
    ) => Effect.Effect<PluginStateSnapshot, PluginOperationError>;
    readonly updateFromSource: (
      input: PluginUpdateFromSourceInput,
    ) => Effect.Effect<PluginRecord, PluginOperationError>;
    readonly call: (
      input: PluginCallInput,
    ) => Effect.Effect<PluginCallResult, PluginOperationError>;
    readonly runAction: (
      input: PluginRunActionInput,
    ) => Effect.Effect<PluginCallResult, PluginOperationError>;
    readonly logs: (input: PluginLogsInput) => Effect.Effect<PluginLogsResult>;
    readonly getActiveMcpPluginIdsForProject: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly pluginId: PluginId; readonly toolNames: ReadonlyArray<string> }>
    >;
    readonly listMcpToolsForPlugin: (
      pluginId: PluginId,
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<PluginMcpToolDescriptor>>;
    readonly callMcpTool: (
      pluginId: PluginId,
      toolName: string,
      args: Record<string, unknown>,
      ctx: PluginMcpToolContext,
    ) => Effect.Effect<unknown, PluginOperationError>;
    readonly resolveInstructionsForThread: (
      ctx: PluginInstructionContext,
    ) => Effect.Effect<ReadonlyArray<PluginResolvedInstruction>>;
    readonly resolvePluginAsset: (
      pluginId: PluginId,
      assetSubPath: string,
    ) => Effect.Effect<PluginAssetResolution, PluginOperationError>;
    readonly dispatchPluginHttp: (
      pluginId: PluginId,
      method: string,
      subPath: string,
      req: Omit<PluginHttpRequest, "params">,
    ) => Effect.Effect<PluginHttpDispatchResult | null, PluginOperationError>;
    readonly bindOrchestrationServices: (services: {
      readonly threadLaunch?: ThreadLaunchService.ThreadLaunchService["Service"] | undefined;
      readonly threadManagement?:
        | ThreadManagementService.ThreadManagementService["Service"]
        | undefined;
    }) => Effect.Effect<void>;
    readonly startWatching: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/plugins/PluginRuntime") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pluginStore = yield* PluginStore.PluginStore;
  const discovery = yield* PluginDiscovery.PluginDiscovery;
  const pushGate = yield* PluginPushGate.PluginPushGate;

  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const projectionStoreOpt = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const eventSinkOpt = yield* Effect.serviceOption(EventSink.EventSinkV2);
  // Bound after orchestration startup via bindOrchestrationServices to avoid an import cycle.
  let threadLaunchOpt: Option.Option<ThreadLaunchService.ThreadLaunchService["Service"]> =
    Option.none();
  let threadMgmtOpt: Option.Option<ThreadManagementService.ThreadManagementService["Service"]> =
    Option.none();
  const httpServerOpt = yield* Effect.serviceOption(HttpServer.HttpServer);

  const runtimeContext = yield* Effect.context<never>();
  const runPromise = Effect.runPromiseWith(runtimeContext);
  const runFork = Effect.runForkWith(runtimeContext);

  const serverBaseUrl = getServerBaseUrl(httpServerOpt, config.port);
  const mutationLock = yield* Semaphore.make(1);
  const streamPubSub = yield* PubSub.unbounded<PluginStreamEvent>();

  const plugins = new Map<PluginId, ManagedPluginState>();
  let builtinsCache: ReadonlyArray<BuiltinPlugins.BuiltinPluginEntry> = [];
  let snapshotRevision = 0;

  const toPluginRecord = (state: ManagedPluginState): PluginRecord => ({
    id: state.persisted.id,
    manifest: state.manifest,
    source: state.persisted.source,
    installDir: state.persisted.installDir,
    enabled: state.persisted.enabled,
    trusted: state.persisted.trusted,
    scope: state.persisted.scope,
    status: state.status,
    ...(state.error === undefined ? {} : { error: state.error }),
    revision: state.revision,
    ...(state.clientRevision === undefined ? {} : { clientRevision: state.clientRevision }),
    hasServer: state.manifest.server !== undefined,
    hasClient: state.manifest.client !== undefined,
    settings: state.persisted.settings,
    projectSettings: state.persisted.projectSettings,
    registeredMcpTools:
      state.active === undefined
        ? []
        : Array.from(state.active.mcpTools.keys()).toSorted((a, b) => a.localeCompare(b)),
    registeredPushGates: pushGate.listGatesForPlugin(state.persisted.id),
    declarativeActions:
      state.active === undefined
        ? []
        : Array.from(state.active.declarativeActions.values()).map((entry) => entry.action),
    declarativeBadges:
      state.active === undefined ? [] : Array.from(state.active.declarativeBadges.values()),
    installedAt: state.persisted.installedAt,
    updatedAt: state.persisted.updatedAt,
  });

  const buildSnapshot = (): PluginStateSnapshot => {
    const records = Array.from(plugins.values())
      .toSorted((left, right) => left.persisted.id.localeCompare(right.persisted.id))
      .map(toPluginRecord);
    const installedIds = new Set(records.map((record) => record.id));
    const builtins: ReadonlyArray<BuiltinPluginTemplate> = builtinsCache.map((entry) => ({
      builtinId: entry.builtinId,
      manifest: entry.manifest,
      installed: installedIds.has(entry.manifest.id),
    }));
    return {
      revision: snapshotRevision,
      plugins: records,
      builtins,
    };
  };

  // Snapshot broadcasts run inside caller-owned mutation spans.
  const publishSnapshot = Effect.fnUntraced(function* () {
    snapshotRevision += 1;
    const snapshot = buildSnapshot();
    yield* PubSub.publish(streamPubSub, { type: "snapshot", snapshot });
    return snapshot;
  });

  const isActiveForProjectNow = (
    pluginId: PluginId,
    projectId: ProjectId | null | undefined,
  ): boolean => {
    const state = plugins.get(pluginId);
    if (state === undefined) return false;
    if (!state.persisted.enabled || !state.persisted.trusted) return false;
    if (state.status !== "active" && state.status !== "loading") return false;
    return isPluginActiveForProject(state.persisted, projectId);
  };

  const isReadyForProjectNow = (
    pluginId: PluginId,
    projectId: ProjectId | null | undefined,
  ): boolean => {
    const state = plugins.get(pluginId);
    if (state === undefined) return false;
    if (!state.persisted.enabled || !state.persisted.trusted || state.status !== "active") {
      return false;
    }
    return isPluginActiveForProject(state.persisted, projectId);
  };

  // Plugin log callbacks run at high frequency without creating per-log spans.
  const emitLogEffect = Effect.fnUntraced(function* (
    pluginId: PluginId,
    level: PluginLogLevel,
    message: string,
    data?: unknown,
  ) {
    const id = yield* random.uuidV4();
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const entry: PluginLogEntry = {
      id,
      pluginId,
      timestamp,
      level,
      message,
      ...(data === undefined ? {} : { data: toJsonSafe(data) }),
    };
    yield* pluginStore.appendLog(entry);
    yield* PubSub.publish(streamPubSub, { type: "log", entry });
  });

  const runGitEffect = Effect.fn("PluginRuntime.runGit")(function* (
    cwd: string,
    args: ReadonlyArray<string>,
  ) {
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", args, {
            cwd: path.resolve(cwd),
            env: { GIT_TERMINAL_PROMPT: "0" },
            extendEnv: true,
            stdin: "ignore",
          }),
        );
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr)),
            child.exitCode,
          ],
          { concurrency: "unbounded" },
        );
        return { exitCode: Number(exitCode), stdout, stderr };
      }),
    ).pipe(
      Effect.timeoutOption(GIT_COMMAND_TIMEOUT),
      Effect.orElseSucceed(() => Option.none()),
    );
    return Option.getOrElse(result, () => ({
      exitCode: 1,
      stdout: "",
      stderr: "Git command failed or timed out.",
    }));
  });

  const hostBridgeDeps: HostBridgeDeps = {
    runPromise,
    runFork,
    getState: (pluginId) => plugins.get(pluginId),
    isActiveForProjectNow,
    publishSnapshotAsync: () => {
      void runFork(publishSnapshot());
    },
    emitLog: (pluginId, level, message, data) => {
      void runFork(emitLogEffect(pluginId, level, message, data));
    },
    emitEvent: (pluginId, channel, payload, target) => {
      void runFork(
        Effect.gen(function* () {
          const timestamp = DateTime.formatIso(yield* DateTime.now);
          const event: PluginEventMessage = {
            pluginId,
            channel,
            payload: toJsonSafe(payload),
            ...(target?.projectId === undefined ? {} : { projectId: target.projectId }),
            ...(target?.threadId === undefined ? {} : { threadId: target.threadId }),
            timestamp,
          };
          yield* PubSub.publish(streamPubSub, { type: "pluginEvent", event });
        }),
      );
    },
    pluginStore,
    pluginPushGate: pushGate,
    projectStoreOpt,
    projectionStoreOpt,
    eventSinkOpt,
    getThreadLaunchOpt: () => threadLaunchOpt,
    getThreadMgmtOpt: () => threadMgmtOpt,
    random,
    runGitEffect,
    env: {
      baseDir: config.baseDir,
      stateDir: config.stateDir,
      pluginsDir: config.pluginsDir,
      serverBaseUrl,
    },
  };

  const cleanupActiveInstance = Effect.fn("PluginRuntime.cleanupActiveInstance")(function* (
    pluginId: PluginId,
    instance: ActivePluginInstance,
  ) {
    if (instance.deactivateModule !== undefined) {
      const deactivateFn = instance.deactivateModule;
      yield* Effect.tryPromise({
        try: () =>
          withinTimeout(
            Promise.resolve().then(() => deactivateFn()),
            MODULE_DEACTIVATE_TIMEOUT_MS,
            `Plugin "${pluginId}" deactivate`,
          ),
        catch: (cause) =>
          new PluginOperationError({
            pluginId,
            operation: "deactivate",
            detail: formatUnknownError(cause),
          }),
      }).pipe(
        Effect.catch((error) =>
          emitLogEffect(pluginId, "warn", `Deactivate failed: ${error.detail}`),
        ),
      );
    }

    const disposers = [...instance.disposers].toReversed();
    instance.disposers.length = 0;
    for (const dispose of disposers) {
      yield* Effect.tryPromise({
        try: () => Promise.resolve().then(() => dispose()),
        catch: (cause) =>
          new PluginOperationError({
            pluginId,
            operation: "dispose",
            detail: formatUnknownError(cause),
          }),
      }).pipe(
        Effect.catch((error) =>
          emitLogEffect(pluginId, "warn", `Disposer failed: ${error.detail}`),
        ),
      );
    }

    instance.rpcHandlers.clear();
    instance.httpRoutes.length = 0;
    instance.mcpTools.clear();
    instance.instructionProviders.length = 0;
    instance.settingsListeners.length = 0;
    instance.declarativeBadges.clear();
    instance.declarativeActions.clear();
  });

  const deactivateState = Effect.fn("PluginRuntime.deactivateState")(function* (
    state: ManagedPluginState,
  ) {
    const active = state.active;
    state.active = undefined;
    if (active !== undefined) {
      yield* cleanupActiveInstance(state.persisted.id, active);
    }
    state.status = "inactive";
    state.error = undefined;
  });

  const activateState = Effect.fn("PluginRuntime.activateState")(function* (
    state: ManagedPluginState,
  ) {
    const pluginId = state.persisted.id;
    yield* deactivateState(state);

    if (!state.persisted.enabled || !state.persisted.trusted) {
      state.status = "inactive";
      state.error = undefined;
      return;
    }

    state.revision += 1;
    state.error = undefined;

    if (state.manifest.server === undefined) {
      state.active = makeEmptyActiveInstance();
      state.status = "active";
      return;
    }

    state.status = "loading";
    const entryPath = yield* discovery
      .resolveContainedFile(state.persisted.installDir, state.manifest.server.entry)
      .pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.gen(function* () {
            state.status = "error";
            state.error = error.message;
            yield* emitLogEffect(pluginId, "error", error.message);
            return Option.none<string>();
          }),
        ),
      );
    if (Option.isNone(entryPath)) {
      return;
    }

    const instance = makeEmptyActiveInstance();
    state.active = instance;
    const host = buildServerPluginHost(
      pluginId,
      state.persisted.installDir,
      state.manifest,
      instance,
      hostBridgeDeps,
    );

    const loadId = ++pluginLoadCounter;
    const moduleUrl = `${NodeURL.pathToFileURL(entryPath.value).href}?load=${loadId}`;

    const loaded = yield* Effect.tryPromise({
      try: async () => {
        ensurePluginReloadHooks();
        forgetCommonJsCache(entryPath.value);
        const mod = (await withinTimeout(
          import(moduleUrl),
          MODULE_LOAD_TIMEOUT_MS,
          `Plugin "${pluginId}" import`,
        )) as LoadedPluginModule;
        const activateFn =
          typeof mod.activate === "function"
            ? mod.activate
            : typeof mod.default?.activate === "function"
              ? mod.default.activate
              : undefined;
        const deactivateFn =
          typeof mod.deactivate === "function"
            ? mod.deactivate
            : typeof mod.default?.deactivate === "function"
              ? mod.default.deactivate
              : undefined;
        let returnedDisposer: (() => unknown) | undefined;
        if (activateFn !== undefined) {
          const result = await withinTimeout(
            Promise.resolve().then(() => activateFn(host)),
            MODULE_LOAD_TIMEOUT_MS,
            `Plugin "${pluginId}" activate`,
          );
          if (typeof result === "function") {
            returnedDisposer = result as () => unknown;
          }
        }
        return { deactivateFn, returnedDisposer };
      },
      catch: (cause) =>
        new PluginOperationError({
          pluginId,
          operation: "activate",
          detail: formatUnknownError(cause),
        }),
    }).pipe(
      Effect.asSome,
      Effect.catch((error) =>
        Effect.gen(function* () {
          state.active = undefined;
          yield* cleanupActiveInstance(pluginId, instance);
          state.status = "error";
          state.error = error.detail;
          yield* emitLogEffect(pluginId, "error", `Activation failed: ${error.detail}`);
          return Option.none();
        }),
      ),
    );

    if (Option.isNone(loaded)) {
      return;
    }

    const { deactivateFn, returnedDisposer } = loaded.value;
    if (returnedDisposer !== undefined) {
      instance.disposers.push(() => {
        const res = returnedDisposer();
        return res instanceof Promise ? res.then(() => undefined) : undefined;
      });
    }
    state.active = {
      ...instance,
      deactivateModule: deactivateFn,
    };
    state.status = "active";
    state.error = undefined;
  });

  const persistCurrentRegistry = Effect.fn("PluginRuntime.persistCurrentRegistry")(function* () {
    const entries: Record<string, PluginStore.PluginPersistedEntry> = {};
    for (const [id, state] of plugins) {
      entries[id] = state.persisted;
    }
    yield* pluginStore.saveRegistry({ version: 1, entries }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginOperationError({
            operation: "saveRegistry",
            detail: cause.message,
          }),
      ),
    );
  });

  const listBuiltins = BuiltinPlugins.listBuiltinPlugins().pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
    Effect.provideService(Path.Path, path),
  );

  const syncAndReloadUnlocked = Effect.fn("PluginRuntime.syncAndReloadUnlocked")(function* (
    options: {
      readonly targetPluginId?: PluginId | undefined;
      readonly forceReloadAll?: boolean | undefined;
      readonly initializeFromDisk?: boolean | undefined;
    } = {},
  ) {
    builtinsCache = yield* listBuiltins;
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    let registryDirty = false;

    if (options.initializeFromDisk) {
      const persistedRegistry = yield* pluginStore.loadRegistry.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to load plugin registry; starting empty.", {
            reason: error.message,
          }).pipe(Effect.as<PluginStore.PluginPersistedRegistry>({ version: 1, entries: {} })),
        ),
      );
      for (const entry of Object.values(persistedRegistry.entries)) {
        plugins.set(entry.id, {
          persisted: entry,
          manifest: fallbackManifest(entry.id),
          clientRevision: undefined,
          revision: 0,
          status: "inactive",
          error: undefined,
          active: undefined,
        });
      }
    }

    const installed = yield* discovery.scanInstalledPlugins;
    for (const item of installed) {
      const existing = plugins.get(item.manifest.id);
      if (existing === undefined) {
        const entry: PluginStore.PluginPersistedEntry = {
          id: item.manifest.id,
          source: item.isSymlink
            ? { kind: "local-link", sourcePath: item.realDir }
            : { kind: "local-copy", sourcePath: item.pluginDir },
          installDir: item.pluginDir,
          enabled: true,
          trusted: true,
          scope: defaultScopeForManifest(item.manifest),
          settings: {},
          projectSettings: {},
          installedAt: nowIso,
          updatedAt: nowIso,
        };
        plugins.set(entry.id, {
          persisted: entry,
          manifest: item.manifest,
          clientRevision: undefined,
          revision: 0,
          status: "inactive",
          error: undefined,
          active: undefined,
        });
        registryDirty = true;
      }
    }

    if (Option.isSome(projectStoreOpt)) {
      const projectRows = yield* projectStoreOpt.value
        .list()
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectStore.ProjectRow>));
      const repoPlugins = yield* discovery.scanProjectPlugins(
        projectRows.map((row) => ({
          projectId: row.projectId,
          workspaceRoot: row.workspaceRoot,
        })),
      );
      for (const repoPlugin of repoPlugins) {
        if (!plugins.has(repoPlugin.manifest.id)) {
          const entry: PluginStore.PluginPersistedEntry = {
            id: repoPlugin.manifest.id,
            source: {
              kind: "repo-discovered",
              projectId: repoPlugin.projectId,
              repoPath: repoPlugin.repoPath,
            },
            installDir: repoPlugin.pluginDir,
            enabled: false,
            trusted: false,
            scope: { kind: "projects", projectIds: [repoPlugin.projectId] },
            settings: {},
            projectSettings: {},
            installedAt: nowIso,
            updatedAt: nowIso,
          };
          plugins.set(entry.id, {
            persisted: entry,
            manifest: repoPlugin.manifest,
            clientRevision: undefined,
            revision: 0,
            status: "inactive",
            error: undefined,
            active: undefined,
          });
          registryDirty = true;
        }
      }
    }

    for (const state of plugins.values()) {
      const pluginId = state.persisted.id;
      const isTarget = options.targetPluginId === undefined || options.targetPluginId === pluginId;
      if (!isTarget) continue;

      const manifestResult = yield* discovery.readManifest(state.persisted.installDir).pipe(
        Effect.asSome,
        Effect.catch((error) =>
          Effect.gen(function* () {
            yield* deactivateState(state);
            state.status = "error";
            state.error = error.message;
            state.clientRevision = undefined;
            yield* emitLogEffect(pluginId, "error", error.message);
            return Option.none<PluginManifest>();
          }),
        ),
      );
      if (Option.isNone(manifestResult)) continue;

      state.manifest = manifestResult.value;
      state.clientRevision = yield* discovery
        .computeClientRevision(state.persisted.installDir, manifestResult.value)
        .pipe(Effect.orElseSucceed(() => undefined));

      const shouldActivate = state.persisted.enabled && state.persisted.trusted;
      if (!shouldActivate) {
        yield* deactivateState(state);
        continue;
      }

      if (
        options.forceReloadAll ||
        options.targetPluginId === pluginId ||
        state.active === undefined ||
        state.status !== "active"
      ) {
        yield* activateState(state);
      }
    }

    if (registryDirty) {
      yield* persistCurrentRegistry().pipe(Effect.ignore({ log: true }));
    }

    return yield* publishSnapshot();
  });

  // Initial startup discovery & activation.
  yield* syncAndReloadUnlocked({ initializeFromDisk: true, forceReloadAll: true }).pipe(
    mutationLock.withPermits(1),
  );

  // Deactivate all plugins cleanly when the runtime scope closes.
  yield* Effect.addFinalizer(() =>
    Effect.forEach(Array.from(plugins.values()), (state) => deactivateState(state), {
      concurrency: 1,
    }).pipe(Effect.asVoid),
  );

  const list: PluginRuntime["Service"]["list"] = Effect.sync(buildSnapshot).pipe(
    Effect.withSpan("PluginRuntime.list"),
  );

  const subscribe: PluginRuntime["Service"]["subscribe"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(streamPubSub);
      const initial = buildSnapshot();
      return Stream.concat(
        Stream.succeed<PluginStreamEvent>({ type: "snapshot", snapshot: initial }),
        Stream.fromSubscription(subscription),
      );
    }),
  );

  const install: PluginRuntime["Service"]["install"] = Effect.fn("PluginRuntime.install")(
    function* (input) {
      const artifact = yield* discovery.installPlugin(input).pipe(
        Effect.mapError(
          (error) =>
            new PluginOperationError({
              operation: "install",
              detail: error.message,
            }),
        ),
      );
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const existing = plugins.get(artifact.manifest.id);
      const entry: PluginStore.PluginPersistedEntry = {
        id: artifact.manifest.id,
        source: artifact.source,
        installDir: artifact.installDir,
        enabled: input.enable ?? existing?.persisted.enabled ?? true,
        trusted: true,
        scope:
          input.scope ?? existing?.persisted.scope ?? defaultScopeForManifest(artifact.manifest),
        settings: existing?.persisted.settings ?? {},
        projectSettings: existing?.persisted.projectSettings ?? {},
        installedAt: existing?.persisted.installedAt ?? nowIso,
        updatedAt: nowIso,
      };
      const clientRevision = yield* discovery
        .computeClientRevision(artifact.installDir, artifact.manifest)
        .pipe(Effect.orElseSucceed(() => undefined));

      const state: ManagedPluginState = existing ?? {
        persisted: entry,
        manifest: artifact.manifest,
        clientRevision,
        revision: 0,
        status: "inactive",
        error: undefined,
        active: undefined,
      };
      state.persisted = entry;
      state.manifest = artifact.manifest;
      state.clientRevision = clientRevision;
      plugins.set(entry.id, state);

      yield* persistCurrentRegistry();
      if (entry.enabled && entry.trusted) {
        yield* activateState(state);
      } else {
        yield* deactivateState(state);
      }
      builtinsCache = yield* listBuiltins;
      yield* publishSnapshot();
      return toPluginRecord(state);
    },
    (effect) => mutationLock.withPermits(1)(effect),
  );

  const uninstall: PluginRuntime["Service"]["uninstall"] = Effect.fn("PluginRuntime.uninstall")(
    function* (input) {
      const state = plugins.get(input.pluginId);
      if (state === undefined) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "uninstall",
          detail: "Plugin is not installed.",
        });
      }
      yield* deactivateState(state);
      yield* discovery
        .removeInstalledFiles({
          id: state.persisted.id,
          source: state.persisted.source,
          installDir: state.persisted.installDir,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new PluginOperationError({
                pluginId: input.pluginId,
                operation: "uninstall",
                detail: error.message,
              }),
          ),
        );
      yield* pluginStore.kvClearPlugin(input.pluginId).pipe(Effect.ignore({ log: true }));
      plugins.delete(input.pluginId);
      yield* persistCurrentRegistry();
      builtinsCache = yield* listBuiltins;
      return yield* publishSnapshot();
    },
    (effect) => mutationLock.withPermits(1)(effect),
  );

  const updateConfig: PluginRuntime["Service"]["updateConfig"] = Effect.fn(
    "PluginRuntime.updateConfig",
  )(
    function* (input) {
      const state = plugins.get(input.pluginId);
      if (state === undefined) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "updateConfig",
          detail: "Plugin was not found.",
        });
      }

      const prev = state.persisted;
      const nextProjectSettings: Record<string, Record<string, unknown>> = {
        ...prev.projectSettings,
      };
      if (input.projectId !== undefined && input.projectSettings !== undefined) {
        nextProjectSettings[input.projectId] = input.projectSettings;
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const next: PluginStore.PluginPersistedEntry = {
        ...prev,
        enabled: input.enabled ?? prev.enabled,
        trusted: input.trusted ?? prev.trusted,
        scope: input.scope ?? prev.scope,
        settings: input.settings ?? prev.settings,
        projectSettings: nextProjectSettings,
        updatedAt: nowIso,
      };
      state.persisted = next;

      yield* persistCurrentRegistry();

      const wasRunnable = prev.enabled && prev.trusted;
      const isRunnable = next.enabled && next.trusted;
      if (isRunnable && (!wasRunnable || state.status !== "active")) {
        yield* activateState(state);
      } else if (!isRunnable && wasRunnable) {
        yield* deactivateState(state);
      } else if (
        isRunnable &&
        state.active !== undefined &&
        (input.settings !== undefined || input.projectSettings !== undefined)
      ) {
        const effective = resolvePluginEffectiveSettings(
          {
            manifest: state.manifest,
            settings: next.settings,
            projectSettings: next.projectSettings,
          },
          input.projectId,
        );
        for (const listener of state.active.settingsListeners.slice()) {
          yield* Effect.try({
            try: () => listener(effective, input.projectId),
            catch: (cause) =>
              new PluginOperationError({
                pluginId: input.pluginId,
                operation: "onSettingsChange",
                detail: formatUnknownError(cause),
              }),
          }).pipe(
            Effect.catch((error) =>
              emitLogEffect(input.pluginId, "warn", `Settings listener failed: ${error.detail}`),
            ),
          );
        }
      }

      yield* publishSnapshot();
      return toPluginRecord(state);
    },
    (effect) => mutationLock.withPermits(1)(effect),
  );

  const reload: PluginRuntime["Service"]["reload"] = Effect.fn("PluginRuntime.reload")(
    function* (input) {
      if (input.pluginId !== undefined && !plugins.has(input.pluginId)) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "reload",
          detail: "Plugin was not found.",
        });
      }
      return yield* syncAndReloadUnlocked({
        targetPluginId: input.pluginId,
        forceReloadAll: input.pluginId === undefined,
      });
    },
    (effect) => mutationLock.withPermits(1)(effect),
  );

  const updateFromSource: PluginRuntime["Service"]["updateFromSource"] = Effect.fn(
    "PluginRuntime.updateFromSource",
  )(
    function* (input) {
      const state = plugins.get(input.pluginId);
      if (state === undefined) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "updateFromSource",
          detail: "Plugin was not found.",
        });
      }
      const manifest = yield* discovery
        .updateFromSource({
          id: state.persisted.id,
          source: state.persisted.source,
          installDir: state.persisted.installDir,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new PluginOperationError({
                pluginId: input.pluginId,
                operation: "updateFromSource",
                detail: error.message,
              }),
          ),
        );
      state.manifest = manifest;
      state.persisted = {
        ...state.persisted,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      };
      state.clientRevision = yield* discovery
        .computeClientRevision(state.persisted.installDir, manifest)
        .pipe(Effect.orElseSucceed(() => undefined));
      yield* persistCurrentRegistry();
      if (state.persisted.enabled && state.persisted.trusted) {
        yield* activateState(state);
      } else {
        yield* deactivateState(state);
      }
      yield* publishSnapshot();
      return toPluginRecord(state);
    },
    (effect) => mutationLock.withPermits(1)(effect),
  );

  const resolveProjectIdForContext = Effect.fn("PluginRuntime.resolveProjectIdForContext")(
    function* (projectId: ProjectId | undefined, threadId: ThreadId | undefined) {
      if (projectId !== undefined) return projectId;
      if (threadId !== undefined && Option.isSome(projectionStoreOpt)) {
        const thread = yield* projectionStoreOpt.value
          .findThread(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (thread !== null) return thread.projectId;
      }
      return undefined;
    },
  );

  const call: PluginRuntime["Service"]["call"] = Effect.fn("PluginRuntime.call")(function* (input) {
    const state = plugins.get(input.pluginId);
    if (state === undefined) {
      return yield* new PluginOperationError({
        pluginId: input.pluginId,
        operation: "call",
        detail: "Plugin was not found.",
      });
    }
    const projectId = yield* resolveProjectIdForContext(input.projectId, input.threadId);
    if (!isReadyForProjectNow(input.pluginId, projectId)) {
      return yield* new PluginOperationError({
        pluginId: input.pluginId,
        operation: "call",
        detail: "Plugin is not active for this project.",
      });
    }
    const handler = state.active?.rpcHandlers.get(input.method);
    if (handler === undefined) {
      return yield* new PluginOperationError({
        pluginId: input.pluginId,
        operation: "call",
        detail: `RPC method "${input.method}" is not registered.`,
      });
    }
    const result = yield* Effect.tryPromise({
      try: () =>
        Promise.resolve(
          handler(input.payload, {
            ...(projectId === undefined ? {} : { projectId }),
            ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
          }),
        ),
      catch: (cause) =>
        new PluginOperationError({
          pluginId: input.pluginId,
          operation: "call",
          detail: formatUnknownError(cause),
        }),
    });
    return { result: toJsonSafe(result) } satisfies PluginCallResult;
  });

  const runAction: PluginRuntime["Service"]["runAction"] = Effect.fn("PluginRuntime.runAction")(
    function* (input) {
      const state = plugins.get(input.pluginId);
      if (state === undefined) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "runAction",
          detail: "Plugin was not found.",
        });
      }
      const projectId = yield* resolveProjectIdForContext(input.projectId, input.threadId);
      if (!isReadyForProjectNow(input.pluginId, projectId)) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "runAction",
          detail: "Plugin is not active for this project.",
        });
      }
      const entry = state.active?.declarativeActions.get(input.actionId);
      if (entry === undefined) {
        return yield* new PluginOperationError({
          pluginId: input.pluginId,
          operation: "runAction",
          detail: `Action "${input.actionId}" is not registered.`,
        });
      }
      const result = yield* Effect.tryPromise({
        try: () =>
          Promise.resolve(
            entry.handler({
              ...(projectId === undefined ? {} : { projectId }),
              ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
              ...(input.payload === undefined ? {} : { payload: input.payload }),
            }),
          ),
        catch: (cause) =>
          new PluginOperationError({
            pluginId: input.pluginId,
            operation: "runAction",
            detail: formatUnknownError(cause),
          }),
      });
      return { result: toJsonSafe(result) } satisfies PluginCallResult;
    },
  );

  const logs: PluginRuntime["Service"]["logs"] = Effect.fn("PluginRuntime.logs")(function* (input) {
    const entries = yield* pluginStore.listLogs(input.pluginId, input.limit);
    return { entries } satisfies PluginLogsResult;
  });

  const getActiveMcpPluginIdsForProject: PluginRuntime["Service"]["getActiveMcpPluginIdsForProject"] =
    (projectId) =>
      Effect.sync(() => {
        const result: Array<{
          readonly pluginId: PluginId;
          readonly toolNames: ReadonlyArray<string>;
        }> = [];
        for (const state of plugins.values()) {
          if (!isReadyForProjectNow(state.persisted.id, projectId)) continue;
          if (state.active === undefined || state.active.mcpTools.size === 0) continue;
          result.push({
            pluginId: state.persisted.id,
            toolNames: Array.from(state.active.mcpTools.keys()).toSorted((a, b) =>
              a.localeCompare(b),
            ),
          });
        }
        return result.toSorted((left, right) => left.pluginId.localeCompare(right.pluginId));
      }).pipe(Effect.withSpan("PluginRuntime.getActiveMcpPluginIdsForProject"));

  const listMcpToolsForPlugin: PluginRuntime["Service"]["listMcpToolsForPlugin"] = (
    pluginId,
    projectId,
  ) =>
    Effect.sync(() => {
      const state = plugins.get(pluginId);
      if (
        state === undefined ||
        state.active === undefined ||
        !isReadyForProjectNow(pluginId, projectId)
      ) {
        return [];
      }
      return Array.from(state.active.mcpTools.values())
        .map((tool): PluginMcpToolDescriptor => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }))
        .toSorted((left, right) => left.name.localeCompare(right.name));
    }).pipe(Effect.withSpan("PluginRuntime.listMcpToolsForPlugin"));

  const callMcpTool: PluginRuntime["Service"]["callMcpTool"] = Effect.fn(
    "PluginRuntime.callMcpTool",
  )(function* (pluginId, toolName, args, ctx) {
    const state = plugins.get(pluginId);
    if (state === undefined || state.active === undefined) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "callMcpTool",
        detail: "Plugin is not active.",
      });
    }
    if (!isReadyForProjectNow(pluginId, ctx.projectId)) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "callMcpTool",
        detail: "Plugin is not active for this project.",
      });
    }
    const tool = state.active.mcpTools.get(toolName);
    if (tool === undefined) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "callMcpTool",
        detail: `MCP tool "${toolName}" is not registered.`,
      });
    }
    return yield* Effect.tryPromise({
      try: () => Promise.resolve(tool.handler(args, ctx)),
      catch: (cause) =>
        new PluginOperationError({
          pluginId,
          operation: "callMcpTool",
          detail: formatUnknownError(cause),
        }),
    });
  });

  const resolveInstructionsForThread: PluginRuntime["Service"]["resolveInstructionsForThread"] =
    Effect.fn("PluginRuntime.resolveInstructionsForThread")(function* (ctx) {
      const results: Array<PluginResolvedInstruction> = [];
      const sortedStates = Array.from(plugins.values()).toSorted((left, right) =>
        left.persisted.id.localeCompare(right.persisted.id),
      );
      for (const state of sortedStates) {
        const pluginId = state.persisted.id;
        if (state.active === undefined || !isReadyForProjectNow(pluginId, ctx.projectId)) continue;
        for (const provider of state.active.instructionProviders.slice()) {
          const text = yield* Effect.tryPromise({
            try: () => Promise.resolve(provider(ctx)),
            catch: (cause) =>
              new PluginOperationError({
                pluginId,
                operation: "resolveInstructions",
                detail: formatUnknownError(cause),
              }),
          }).pipe(
            Effect.catch((error) =>
              emitLogEffect(pluginId, "warn", `Instructions provider failed: ${error.detail}`).pipe(
                Effect.as(null),
              ),
            ),
          );
          if (typeof text === "string" && text.trim().length > 0) {
            results.push({
              pluginId,
              title: state.manifest.name,
              text: text.trim(),
            });
          }
        }
      }
      return results;
    });

  const resolvePluginAsset: PluginRuntime["Service"]["resolvePluginAsset"] = Effect.fn(
    "PluginRuntime.resolvePluginAsset",
  )(function* (pluginId, assetSubPath) {
    const state = plugins.get(pluginId);
    if (state === undefined) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "resolveAsset",
        detail: "Plugin was not found.",
      });
    }
    if (!state.persisted.enabled || !state.persisted.trusted) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "resolveAsset",
        detail: "Plugin is not enabled.",
      });
    }
    const filePath = yield* discovery
      .resolveContainedFile(state.persisted.installDir, assetSubPath)
      .pipe(
        Effect.mapError(
          (error) =>
            new PluginOperationError({
              pluginId,
              operation: "resolveAsset",
              detail: error.message,
            }),
        ),
      );
    return {
      filePath,
      contentType: mimeTypeForAsset(filePath),
      revision: state.clientRevision ?? String(state.revision),
    } satisfies PluginAssetResolution;
  });

  const dispatchPluginHttp: PluginRuntime["Service"]["dispatchPluginHttp"] = Effect.fn(
    "PluginRuntime.dispatchPluginHttp",
  )(function* (pluginId, method, subPath, req) {
    const state = plugins.get(pluginId);
    if (state === undefined || state.active === undefined) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "dispatchHttp",
        detail: "Plugin is not active.",
      });
    }
    if (!isReadyForProjectNow(pluginId, req.projectId)) {
      return yield* new PluginOperationError({
        pluginId,
        operation: "dispatchHttp",
        detail: "Plugin is not active for this project.",
      });
    }
    const upperMethod = method.toUpperCase();
    const normalizedPath = normalizeSubPath(subPath);
    for (const route of state.active.httpRoutes) {
      if (route.method !== "*" && route.method !== upperMethod) continue;
      const params = matchRoutePattern(route.subPath, normalizedPath);
      if (params === null) continue;
      const response = yield* Effect.tryPromise({
        try: () =>
          Promise.resolve(
            route.handler({
              ...req,
              method: upperMethod,
              path: normalizedPath,
              params,
            }),
          ),
        catch: (cause) =>
          new PluginOperationError({
            pluginId,
            operation: "dispatchHttp",
            detail: formatUnknownError(cause),
          }),
      });
      return {
        status: response.status ?? 200,
        ...(response.headers === undefined ? {} : { headers: response.headers }),
        body: response.body,
      } satisfies PluginHttpDispatchResult;
    }
    return null;
  });

  const watchSingleDirectory = (
    dir: string,
  ): Stream.Stream<void, never, FileSystem.FileSystem | Path.Path> =>
    watchDirectoryPath(
      dir,
      fs.watch(dir, { recursive: true }).pipe(
        Stream.map(() => undefined),
        Stream.catchCause(() => Stream.empty),
      ),
      Effect.succeed(false),
    );

  const startWatching: PluginRuntime["Service"]["startWatching"] = Effect.gen(function* () {
    const watchedRoots = new Set<string>([path.resolve(config.pluginsDir)]);
    for (const state of plugins.values()) {
      if (state.persisted.source.kind === "local-link") {
        watchedRoots.add(path.resolve(state.persisted.source.sourcePath));
      }
    }
    for (const dir of watchedRoots) {
      yield* watchSingleDirectory(dir).pipe(
        Stream.debounce(WATCH_DEBOUNCE),
        Stream.runForEach(() =>
          syncAndReloadUnlocked({ forceReloadAll: true }).pipe(
            mutationLock.withPermits(1),
            Effect.asVoid,
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.forkScoped,
      );
    }
  }).pipe(Effect.withSpan("PluginRuntime.startWatching"));

  const bindOrchestrationServices: PluginRuntime["Service"]["bindOrchestrationServices"] = (
    services,
  ) =>
    Effect.sync(() => {
      if (services.threadLaunch !== undefined) {
        threadLaunchOpt = Option.some(services.threadLaunch);
      }
      if (services.threadManagement !== undefined) {
        threadMgmtOpt = Option.some(services.threadManagement);
      }
    });

  return PluginRuntime.of({
    list,
    subscribe,
    install,
    uninstall,
    updateConfig,
    reload,
    updateFromSource,
    call,
    runAction,
    logs,
    getActiveMcpPluginIdsForProject,
    listMcpToolsForPlugin,
    callMcpTool,
    resolveInstructionsForThread,
    resolvePluginAsset,
    dispatchPluginHttp,
    bindOrchestrationServices,
    startWatching,
  });
});

export const layer = Layer.effect(PluginRuntime, make);
