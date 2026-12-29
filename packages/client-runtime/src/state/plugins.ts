import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpCommonError } from "@t3tools/contracts/environmentHttp";
import {
  PLUGINS_WS_METHODS,
  type PluginEventMessage,
  type PluginId,
  type PluginLogEntry,
  PluginOperationError,
  type PluginRecord,
  type PluginStateSnapshot,
  type PluginStreamEvent,
  isPluginActiveForProject,
} from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { executeConnectedEnvironmentRawHttpRequest } from "./environmentHttpAuth.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentCommand,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

export const MAX_RECENT_PLUGIN_EVENTS = 100;
export const MAX_RECENT_PLUGIN_LOGS = 200;

const PLUGIN_ASSET_TIMEOUT_MS = 15_000;

export interface SequencedPluginEvent {
  readonly seq: number;
  readonly event: PluginEventMessage;
}

export interface PluginStreamState {
  readonly snapshot: PluginStateSnapshot | null;
  readonly lastEventSeq: number;
  readonly recentEvents: ReadonlyArray<SequencedPluginEvent>;
  readonly recentLogs: ReadonlyArray<PluginLogEntry>;
}

export const EMPTY_PLUGIN_STREAM_STATE: PluginStreamState = {
  snapshot: null,
  lastEventSeq: 0,
  recentEvents: [],
  recentLogs: [],
};

export interface PluginAssetFetchInput {
  readonly pluginId: PluginId;
  readonly assetPath: string;
  readonly revision?: string;
}

const EMPTY_PLUGIN_RECORDS: ReadonlyArray<PluginRecord> = [];
const DISCONNECTED_PLUGIN_STREAM_RESULT = AsyncResult.initial<PluginStreamState, never>(false);
const UNSUPPORTED_PLUGIN_STREAM_RESULT = AsyncResult.success<PluginStreamState, never>(
  EMPTY_PLUGIN_STREAM_STATE,
);

const decodeEnvironmentHttpCommonError = Schema.decodeUnknownEffect(
  Schema.toCodecJson(EnvironmentHttpCommonError),
);

function appendBounded<A>(items: ReadonlyArray<A>, next: A, limit: number): ReadonlyArray<A> {
  if (items.length < limit) {
    return [...items, next];
  }
  return [...items.slice(items.length - limit + 1), next];
}

function shallowArrayEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function applyPluginStreamEvent(
  state: PluginStreamState,
  message: PluginStreamEvent,
): PluginStreamState {
  switch (message.type) {
    case "snapshot":
      return {
        ...state,
        snapshot: message.snapshot,
      };
    case "pluginEvent": {
      const seq = state.lastEventSeq + 1;
      return {
        ...state,
        lastEventSeq: seq,
        recentEvents: appendBounded(
          state.recentEvents,
          { seq, event: message.event },
          MAX_RECENT_PLUGIN_EVENTS,
        ),
      };
    }
    case "log":
      return {
        ...state,
        recentLogs: appendBounded(state.recentLogs, message.entry, MAX_RECENT_PLUGIN_LOGS),
      };
  }
}

export function filterActivePluginsForProject(
  plugins: ReadonlyArray<PluginRecord>,
  projectId: ProjectId | null | undefined,
): ReadonlyArray<PluginRecord> {
  if (plugins.length === 0) return EMPTY_PLUGIN_RECORDS;
  return plugins.filter((plugin) => isPluginActiveForProject(plugin, projectId));
}

function normalizePluginAssetPath(assetPath: string): string | null {
  const segments: Array<string> = [];
  for (const rawSegment of assetPath.split("/")) {
    if (rawSegment.length === 0 || rawSegment === ".") continue;
    if (rawSegment === "..") return null;
    segments.push(encodeURIComponent(rawSegment));
  }
  return segments.length === 0 ? null : segments.join("/");
}

function formatPluginAssetUrl(
  httpBaseUrl: string,
  pluginId: PluginId,
  normalizedPath: string,
  revision?: string,
): string {
  const url = new URL(
    environmentEndpointUrl(
      httpBaseUrl,
      `/api/plugins/${encodeURIComponent(pluginId)}/assets/${normalizedPath}`,
    ),
  );
  if (revision !== undefined && revision.length > 0) {
    url.searchParams.set("v", revision);
  }
  return url.toString();
}

export function buildPluginAssetUrl(
  httpBaseUrl: string,
  pluginId: PluginId,
  assetPath: string,
  revision?: string,
): string | null {
  const normalizedPath = normalizePluginAssetPath(assetPath);
  if (normalizedPath === null) return null;
  return formatPluginAssetUrl(httpBaseUrl, pluginId, normalizedPath, revision);
}

const decodePluginAssetTextResponse = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<string, HttpClientError.HttpClientError | EnvironmentHttpCommonError> => {
  if (response.status >= 200 && response.status < 300) {
    return response.text;
  }
  const statusError = new HttpClientError.HttpClientError({
    reason: new HttpClientError.StatusCodeError({ request: response.request, response }),
  });
  return response.json.pipe(
    Effect.flatMap(decodeEnvironmentHttpCommonError),
    Effect.matchEffect({
      onFailure: () => Effect.fail(statusError),
      onSuccess: Effect.fail,
    }),
  );
};

const fetchConnectedPluginAssetText = Effect.fn("clientRuntime.state.fetchPluginAssetText")(
  function* (input: PluginAssetFetchInput) {
    const normalizedPath = normalizePluginAssetPath(input.assetPath);
    if (normalizedPath === null) {
      return yield* new PluginOperationError({
        pluginId: input.pluginId,
        operation: "fetch asset",
        detail: "Invalid plugin asset path.",
      });
    }
    const httpClient = yield* HttpClient.HttpClient;
    return yield* executeConnectedEnvironmentRawHttpRequest({
      method: "GET",
      url: (httpBaseUrl) =>
        formatPluginAssetUrl(httpBaseUrl, input.pluginId, normalizedPath, input.revision),
      timeoutMs: PLUGIN_ASSET_TIMEOUT_MS,
      request: ({ requestUrl, headers }) => {
        let req = HttpClientRequest.get(requestUrl);
        if (headers.authorization !== undefined) {
          req = HttpClientRequest.setHeader(req, "authorization", headers.authorization);
        }
        if (headers.dpop !== undefined) {
          req = HttpClientRequest.setHeader(req, "dpop", headers.dpop);
        }
        return httpClient.execute(req).pipe(Effect.flatMap(decodePluginAssetTextResponse));
      },
    });
  },
);

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createEnvironmentPluginAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | HttpClient.HttpClient | R, E>,
) {
  const sessions = createEnvironmentSessionAtoms(runtime);
  const lifecycleScheduler = createAtomCommandScheduler();
  const serialPerEnvironment = {
    mode: "serial" as const,
    key: ({ environmentId }: { readonly environmentId: EnvironmentId }) => environmentId,
  };
  const serialPerPlugin = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly pluginId: PluginId };
    }) => JSON.stringify([environmentId, input.pluginId]),
  };

  const rawPluginStream = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:plugins:stream",
    tag: PLUGINS_WS_METHODS.subscribe,
    transform: (stream) =>
      stream.pipe(
        Stream.mapAccum(
          () => EMPTY_PLUGIN_STREAM_STATE,
          (state, event) => {
            const next = applyPluginStreamEvent(state, event);
            return [next, [next]] as const;
          },
        ),
      ),
  });

  // Gate subscription on server capability so older hosts never receive plugins.subscribe.
  const pluginStreamAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const config = get(sessions.initialConfigValueAtom(environmentId));
      if (config === null) {
        return DISCONNECTED_PLUGIN_STREAM_RESULT;
      }
      if (config.environment.capabilities.plugins !== true) {
        return UNSUPPORTED_PLUGIN_STREAM_RESULT;
      }
      return get(rawPluginStream({ environmentId, input: {} }));
    }).pipe(Atom.withLabel(`environment-data:plugins:stream-gated:${environmentId}`)),
  );

  const pluginsSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PluginStateSnapshot | null => {
      const result = get(pluginStreamAtom(environmentId));
      return AsyncResult.getOrElse(result, () => EMPTY_PLUGIN_STREAM_STATE).snapshot;
    }).pipe(Atom.withLabel(`environment-data:plugins:snapshot:${environmentId}`)),
  );

  const pluginsListAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get): ReadonlyArray<PluginRecord> =>
        get(pluginsSnapshotAtom(environmentId))?.plugins ?? EMPTY_PLUGIN_RECORDS,
    ).pipe(Atom.withLabel(`environment-data:plugins:list:${environmentId}`)),
  );

  const activePluginsForProjectFamily = Atom.family((key: string) => {
    const [environmentId, projectId] = JSON.parse(key) as readonly [
      EnvironmentId,
      ProjectId | null,
    ];
    return Atom.make((get): ReadonlyArray<PluginRecord> =>
      filterActivePluginsForProject(get(pluginsListAtom(environmentId)), projectId),
    ).pipe(
      Atom.withEquality(shallowArrayEqual),
      Atom.withLabel(`environment-data:plugins:active:${environmentId}:${projectId ?? "global"}`),
    );
  });

  const activePluginsForProjectAtom = (
    environmentId: EnvironmentId,
    projectId: ProjectId | null | undefined,
  ): Atom.Atom<ReadonlyArray<PluginRecord>> =>
    activePluginsForProjectFamily(JSON.stringify([environmentId, projectId ?? null]));

  const pluginEventsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<SequencedPluginEvent> => {
      const result = get(pluginStreamAtom(environmentId));
      return AsyncResult.getOrElse(result, () => EMPTY_PLUGIN_STREAM_STATE).recentEvents;
    }).pipe(Atom.withLabel(`environment-data:plugins:events:${environmentId}`)),
  );

  const pluginLogsStreamAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<PluginLogEntry> => {
      const result = get(pluginStreamAtom(environmentId));
      return AsyncResult.getOrElse(result, () => EMPTY_PLUGIN_STREAM_STATE).recentLogs;
    }).pipe(Atom.withLabel(`environment-data:plugins:logs-stream:${environmentId}`)),
  );

  const pluginsLogsQueryAtom = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:plugins:logs",
    tag: PLUGINS_WS_METHODS.logs,
    staleTimeMs: 5_000,
    idleTtlMs: 60_000,
  });

  const installPlugin = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:install",
    tag: PLUGINS_WS_METHODS.install,
    scheduler: lifecycleScheduler,
    concurrency: serialPerEnvironment,
  });

  const uninstallPlugin = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:uninstall",
    tag: PLUGINS_WS_METHODS.uninstall,
    scheduler: lifecycleScheduler,
    concurrency: serialPerEnvironment,
  });

  const updatePluginConfig = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:update-config",
    tag: PLUGINS_WS_METHODS.updateConfig,
    concurrency: serialPerPlugin,
  });

  const reloadPlugin = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:reload",
    tag: PLUGINS_WS_METHODS.reload,
    scheduler: lifecycleScheduler,
    concurrency: serialPerEnvironment,
  });

  const updatePluginFromSource = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:update-from-source",
    tag: PLUGINS_WS_METHODS.updateFromSource,
    scheduler: lifecycleScheduler,
    concurrency: serialPerEnvironment,
  });

  const callPluginRpc = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:call",
    tag: PLUGINS_WS_METHODS.call,
    concurrency: { mode: "parallel" },
  });

  const runPluginAction = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:plugins:run-action",
    tag: PLUGINS_WS_METHODS.runAction,
    concurrency: { mode: "parallel" },
  });

  const fetchPluginAsset = createEnvironmentCommand(runtime, {
    label: "environment-data:plugins:fetch-asset",
    concurrency: { mode: "parallel" },
    execute: fetchConnectedPluginAssetText,
  });

  const fetchPluginAssetText = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    pluginId: PluginId,
    assetPath: string,
    revision?: string,
  ): Effect.Effect<string, Error> =>
    fetchPluginAsset
      .run(registry, {
        environmentId,
        input: {
          pluginId,
          assetPath,
          ...(revision === undefined ? {} : { revision }),
        },
      })
      .pipe(Effect.mapError(toError));

  return {
    pluginStreamAtom,
    pluginsSnapshotAtom,
    pluginsListAtom,
    activePluginsForProjectAtom,
    pluginEventsAtom,
    pluginLogsStreamAtom,
    pluginsLogsQueryAtom,
    installPlugin,
    uninstallPlugin,
    updatePluginConfig,
    reloadPlugin,
    updatePluginFromSource,
    callPluginRpc,
    runPluginAction,
    fetchPluginAsset,
    fetchPluginAssetText,
  };
}
