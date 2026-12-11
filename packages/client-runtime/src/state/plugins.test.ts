import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IsoDateTime,
  PLUGINS_WS_METHODS,
  PluginId,
  ProjectId,
  type PluginEventMessage,
  type PluginLogEntry,
  type PluginRecord,
  type PluginStateSnapshot,
  type PluginStreamEvent,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  EMPTY_PLUGIN_STREAM_STATE,
  MAX_RECENT_PLUGIN_EVENTS,
  MAX_RECENT_PLUGIN_LOGS,
  applyPluginStreamEvent,
  buildPluginAssetUrl,
  createEnvironmentPluginAtoms,
  filterActivePluginsForProject,
} from "./plugins.ts";

const ENV_ID = EnvironmentId.make("env-plugins-1");
const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const TIMESTAMP = IsoDateTime.make("2026-12-11T12:00:00.000Z");

function makePluginRecord(
  id: string,
  overrides: Partial<Pick<PluginRecord, "enabled" | "scope" | "status" | "revision">> = {},
): PluginRecord {
  const pluginId = PluginId.make(id);
  return {
    id: pluginId,
    manifest: {
      id: pluginId,
      name: `Plugin ${id}`,
      version: "1.0.0",
    },
    source: { kind: "builtin", builtinId: id },
    installDir: `/plugins/${id}`,
    enabled: overrides.enabled ?? true,
    trusted: true,
    scope: overrides.scope ?? { kind: "global" },
    status: overrides.status ?? "active",
    revision: overrides.revision ?? 1,
    hasServer: true,
    hasClient: true,
    settings: {},
    projectSettings: {},
    registeredMcpTools: [],
    registeredPushGates: [],
    declarativeActions: [],
    declarativeBadges: [],
    installedAt: TIMESTAMP,
    updatedAt: TIMESTAMP,
  };
}

function makeSnapshot(revision: number, plugins: ReadonlyArray<PluginRecord>): PluginStateSnapshot {
  return {
    revision,
    plugins,
    builtins: [],
  };
}

function makePluginEvent(id: string, index: number): PluginEventMessage {
  return {
    pluginId: PluginId.make(id),
    channel: "status",
    payload: { index },
    timestamp: TIMESTAMP,
  };
}

function makeLogEntry(id: string, index: number): PluginLogEntry {
  return {
    id: `log-${index}`,
    pluginId: PluginId.make(id),
    timestamp: TIMESTAMP,
    level: "info",
    message: `entry ${index}`,
  };
}

describe("applyPluginStreamEvent", () => {
  it("replaces snapshot while preserving recent events, logs, and event sequence", () => {
    const firstSnapshot = makeSnapshot(1, [makePluginRecord("alpha")]);
    const secondSnapshot = makeSnapshot(2, [
      makePluginRecord("alpha", { revision: 2 }),
      makePluginRecord("beta"),
    ]);

    let state = applyPluginStreamEvent(EMPTY_PLUGIN_STREAM_STATE, {
      type: "snapshot",
      snapshot: firstSnapshot,
    });
    state = applyPluginStreamEvent(state, {
      type: "pluginEvent",
      event: makePluginEvent("alpha", 1),
    });
    state = applyPluginStreamEvent(state, {
      type: "log",
      entry: makeLogEntry("alpha", 1),
    });

    const eventsBefore = state.recentEvents;
    const logsBefore = state.recentLogs;
    const updated = applyPluginStreamEvent(state, {
      type: "snapshot",
      snapshot: secondSnapshot,
    });

    expect(updated.snapshot).toBe(secondSnapshot);
    expect(updated.lastEventSeq).toBe(1);
    expect(updated.recentEvents).toBe(eventsBefore);
    expect(updated.recentLogs).toBe(logsBefore);
  });

  it("assigns monotonic sequence numbers and bounds recentEvents to MAX_RECENT_PLUGIN_EVENTS", () => {
    const snapshot = makeSnapshot(1, [makePluginRecord("alpha")]);
    let state = applyPluginStreamEvent(EMPTY_PLUGIN_STREAM_STATE, {
      type: "snapshot",
      snapshot,
    });
    const logsBefore = state.recentLogs;
    const total = MAX_RECENT_PLUGIN_EVENTS + 15;

    for (let index = 1; index <= total; index += 1) {
      state = applyPluginStreamEvent(state, {
        type: "pluginEvent",
        event: makePluginEvent("alpha", index),
      });
    }

    expect(state.snapshot).toBe(snapshot);
    expect(state.recentLogs).toBe(logsBefore);
    expect(state.lastEventSeq).toBe(total);
    expect(state.recentEvents).toHaveLength(MAX_RECENT_PLUGIN_EVENTS);
    expect(state.recentEvents[0]?.seq).toBe(16);
    expect(state.recentEvents[state.recentEvents.length - 1]?.seq).toBe(total);
    expect(state.recentEvents[0]?.event.payload).toEqual({ index: 16 });
    expect(state.recentEvents[state.recentEvents.length - 1]?.event.payload).toEqual({
      index: total,
    });
  });

  it("bounds recentLogs to MAX_RECENT_PLUGIN_LOGS without disturbing snapshot or events", () => {
    const snapshot = makeSnapshot(1, [makePluginRecord("alpha")]);
    let state = applyPluginStreamEvent(EMPTY_PLUGIN_STREAM_STATE, {
      type: "snapshot",
      snapshot,
    });
    const eventsBefore = state.recentEvents;
    const total = MAX_RECENT_PLUGIN_LOGS + 25;

    for (let index = 1; index <= total; index += 1) {
      state = applyPluginStreamEvent(state, {
        type: "log",
        entry: makeLogEntry("alpha", index),
      });
    }

    expect(state.snapshot).toBe(snapshot);
    expect(state.recentEvents).toBe(eventsBefore);
    expect(state.recentLogs).toHaveLength(MAX_RECENT_PLUGIN_LOGS);
    expect(state.recentLogs[0]?.id).toBe("log-26");
    expect(state.recentLogs[state.recentLogs.length - 1]?.id).toBe(`log-${total}`);
  });
});

describe("filterActivePluginsForProject", () => {
  const globalEnabled = makePluginRecord("global-on", {
    enabled: true,
    scope: { kind: "global" },
  });
  const globalDisabled = makePluginRecord("global-off", {
    enabled: false,
    scope: { kind: "global" },
  });
  const projectAOnly = makePluginRecord("proj-a-only", {
    enabled: true,
    scope: { kind: "projects", projectIds: [PROJECT_A] },
  });
  const projectBOnly = makePluginRecord("proj-b-only", {
    enabled: true,
    scope: { kind: "projects", projectIds: [PROJECT_B] },
  });
  const projectADisabled = makePluginRecord("proj-a-off", {
    enabled: false,
    scope: { kind: "projects", projectIds: [PROJECT_A] },
  });
  const all = [globalEnabled, globalDisabled, projectAOnly, projectBOnly, projectADisabled];

  it("returns enabled global and matching project-scoped plugins", () => {
    expect(filterActivePluginsForProject(all, PROJECT_A).map((plugin) => plugin.id)).toEqual([
      globalEnabled.id,
      projectAOnly.id,
    ]);
    expect(filterActivePluginsForProject(all, PROJECT_B).map((plugin) => plugin.id)).toEqual([
      globalEnabled.id,
      projectBOnly.id,
    ]);
  });

  it("returns only enabled global plugins when projectId is null or undefined", () => {
    expect(filterActivePluginsForProject(all, null).map((plugin) => plugin.id)).toEqual([
      globalEnabled.id,
    ]);
    expect(filterActivePluginsForProject(all, undefined).map((plugin) => plugin.id)).toEqual([
      globalEnabled.id,
    ]);
  });
});

describe("buildPluginAssetUrl", () => {
  it("builds normalized asset URLs with optional revision query param", () => {
    const pluginId = PluginId.make("my.plugin-1");
    expect(
      buildPluginAssetUrl("https://host.example.test:3773", pluginId, "./dist/my file.js", "rev-2"),
    ).toBe(
      "https://host.example.test:3773/api/plugins/my.plugin-1/assets/dist/my%20file.js?v=rev-2",
    );
    expect(buildPluginAssetUrl("https://host.example.test", pluginId, "/styles/theme.css")).toBe(
      "https://host.example.test/api/plugins/my.plugin-1/assets/styles/theme.css",
    );
  });

  it("rejects empty paths and parent traversal segments", () => {
    const pluginId = PluginId.make("alpha");
    expect(buildPluginAssetUrl("https://host.example.test", pluginId, "")).toBeNull();
    expect(buildPluginAssetUrl("https://host.example.test", pluginId, "../secret.js")).toBeNull();
    expect(
      buildPluginAssetUrl("https://host.example.test", pluginId, "dist/../secret.js"),
    ).toBeNull();
  });
});

describe("createEnvironmentPluginAtoms", () => {
  it.effect(
    "gates subscription on plugins capability and streams snapshot, events, and logs over one subscription",
    () =>
      Effect.gen(function* () {
        let subscribeCount = 0;
        const streamQueue = yield* Queue.unbounded<PluginStreamEvent>();
        const target = new PrimaryConnectionTarget({
          environmentId: ENV_ID,
          label: "Local host",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        });

        const makeSession = (supportsPlugins: boolean): RpcSession.RpcSession =>
          ({
            initialConfig: Effect.succeed({
              environment: {
                environmentId: ENV_ID,
                label: "Local host",
                platform: { os: "darwin", arch: "arm64" },
                serverVersion: "1.0.0",
                capabilities: supportsPlugins ? { plugins: true } : {},
              },
            } as unknown as ServerConfig),
            client: {
              [PLUGINS_WS_METHODS.subscribe]: () => {
                subscribeCount += 1;
                return Stream.fromQueue(streamQueue);
              },
            },
          }) as unknown as RpcSession.RpcSession;

        const stateRef = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        });
        const sessionRef = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
          Option.none(),
        );
        const preparedRef = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
          Option.none(),
        );
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: stateRef,
          session: sessionRef,
          prepared: preparedRef,
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            RpcHttp.layerRemoteHttpClient(async () => new Response("ok")),
          ),
        );
        const atoms = createEnvironmentPluginAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() => AtomRegistry.make()),
          (reg) => Effect.sync(() => reg.dispose()),
        );

        yield* AtomRegistry.mount(registry, atoms.pluginsSnapshotAtom(ENV_ID));
        yield* AtomRegistry.mount(registry, atoms.activePluginsForProjectAtom(ENV_ID, PROJECT_A));
        yield* AtomRegistry.mount(registry, atoms.pluginEventsAtom(ENV_ID));
        yield* AtomRegistry.mount(registry, atoms.pluginLogsStreamAtom(ENV_ID));

        expect(registry.get(atoms.pluginsSnapshotAtom(ENV_ID))).toBeNull();
        expect(registry.get(atoms.pluginsListAtom(ENV_ID))).toEqual([]);
        expect(subscribeCount).toBe(0);

        yield* SubscriptionRef.set(sessionRef, Option.some(makeSession(false)));
        yield* Effect.yieldNow;
        expect(registry.get(atoms.pluginsSnapshotAtom(ENV_ID))).toBeNull();
        expect(subscribeCount).toBe(0);

        const globalPlugin = makePluginRecord("global-plugin");
        const projectPlugin = makePluginRecord("project-plugin", {
          scope: { kind: "projects", projectIds: [PROJECT_A] },
        });
        const otherProjectPlugin = makePluginRecord("other-project-plugin", {
          scope: { kind: "projects", projectIds: [PROJECT_B] },
        });
        const snapshot = makeSnapshot(1, [globalPlugin, projectPlugin, otherProjectPlugin]);

        yield* SubscriptionRef.set(sessionRef, Option.some(makeSession(true)));
        yield* Queue.offer(streamQueue, { type: "snapshot", snapshot });
        yield* Queue.offer(streamQueue, {
          type: "pluginEvent",
          event: makePluginEvent("global-plugin", 1),
        });
        yield* Queue.offer(streamQueue, {
          type: "log",
          entry: makeLogEntry("global-plugin", 1),
        });

        const latestLogs = yield* AtomRegistry.toStream(
          registry,
          atoms.pluginLogsStreamAtom(ENV_ID),
        ).pipe(
          Stream.filter((logs) => logs.length === 1),
          Stream.runHead,
        );
        expect(Option.isSome(latestLogs)).toBe(true);
        expect(subscribeCount).toBe(1);
        expect(registry.get(atoms.pluginsSnapshotAtom(ENV_ID))).toEqual(snapshot);
        expect(registry.get(atoms.pluginsListAtom(ENV_ID))).toEqual(snapshot.plugins);
        expect(
          registry.get(atoms.activePluginsForProjectAtom(ENV_ID, PROJECT_A)).map((p) => p.id),
        ).toEqual([globalPlugin.id, projectPlugin.id]);
        expect(registry.get(atoms.pluginEventsAtom(ENV_ID))).toEqual([
          { seq: 1, event: makePluginEvent("global-plugin", 1) },
        ]);
        expect(registry.get(atoms.pluginLogsStreamAtom(ENV_ID))).toEqual([
          makeLogEntry("global-plugin", 1),
        ]);
      }),
  );

  it.effect(
    "fetches remote plugin assets via authenticated DPoP HTTP and retries once on expired credential",
    () =>
      Effect.gen(function* () {
        const calls: Array<{ readonly url: string; readonly headers: Headers }> = [];
        let attempts = 0;
        const target = new RelayConnectionTarget({
          environmentId: ENV_ID,
          label: "Remote relay host",
        });
        const prepared: PreparedConnection = {
          environmentId: ENV_ID,
          label: target.label,
          httpBaseUrl: "https://stale.example.test",
          socketUrl: "wss://stale.example.test/ws",
          httpAuthorization: { _tag: "Dpop", accessToken: "old-token", expiresAtEpochMs: 0 },
          target,
        };

        const fetchFn: typeof globalThis.fetch = async (input, init) => {
          attempts += 1;
          const url = typeof input === "string" || input instanceof URL ? String(input) : input.url;
          calls.push({ url, headers: new Headers(init?.headers) });
          if (attempts === 1) {
            return Response.json(
              {
                _tag: "EnvironmentAuthInvalidError",
                code: "auth_invalid",
                reason: "invalid_credential",
                traceId: "trace-1",
              },
              { status: 401 },
            );
          }
          return new Response("export default function() {}", {
            status: 200,
            headers: { "content-type": "application/javascript" },
          });
        };

        const remoteAuthorization =
          RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization.of({
            authorizeBearer: () => Effect.die("unexpected"),
            authorizeDpop: () => Effect.die("unexpected"),
            authorizeDirectDpop: () => Effect.die("unexpected"),
            authorizeDirectDpopHttp: () => Effect.die("unexpected"),
            authorizeDpopHttp: (input) =>
              Effect.succeed({
                environmentId: ENV_ID,
                label: target.label,
                httpBaseUrl:
                  input.rejectedAccessToken === undefined
                    ? "https://relay-1.example.test"
                    : "https://relay-2.example.test",
                httpAuthorization: {
                  _tag: "Dpop" as const,
                  accessToken: input.rejectedAccessToken === undefined ? "token-1" : "token-2",
                  expiresAtEpochMs: 60_000,
                },
              }),
            rememberCheckedDescriptor: () => Effect.void,
            renewDpopBeforeExpiry: () => Effect.die("unexpected"),
          });
        const dpopSigner = ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("thumbprint"),
          createProof: (input) => Effect.succeed(`proof:${input.method}:${input.url}`),
        });

        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
            Option.some(prepared),
          ),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          _environmentId,
          stream,
        ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtime = Atom.runtime(
          Layer.mergeAll(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(
              RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
              remoteAuthorization,
            ),
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, dpopSigner),
            RpcHttp.layerRemoteHttpClient(fetchFn),
          ),
        );
        const atoms = createEnvironmentPluginAtoms(runtime);
        const registry = yield* Effect.acquireRelease(
          Effect.sync(() => AtomRegistry.make()),
          (reg) => Effect.sync(() => reg.dispose()),
        );

        const source = yield* atoms.fetchPluginAssetText(
          registry,
          ENV_ID,
          PluginId.make("sample-plugin"),
          "dist/client.js",
          "v3",
        );

        expect(source).toBe("export default function() {}");
        expect(calls).toHaveLength(2);
        expect(calls[0]?.url).toBe(
          "https://relay-1.example.test/api/plugins/sample-plugin/assets/dist/client.js?v=v3",
        );
        expect(calls[0]?.headers.get("authorization")).toBe("DPoP token-1");
        expect(calls[0]?.headers.get("dpop")).toBe(
          "proof:GET:https://relay-1.example.test/api/plugins/sample-plugin/assets/dist/client.js?v=v3",
        );
        expect(calls[1]?.url).toBe(
          "https://relay-2.example.test/api/plugins/sample-plugin/assets/dist/client.js?v=v3",
        );
        expect(calls[1]?.headers.get("authorization")).toBe("DPoP token-2");
        expect(calls[1]?.headers.get("dpop")).toBe(
          "proof:GET:https://relay-2.example.test/api/plugins/sample-plugin/assets/dist/client.js?v=v3",
        );
      }),
  );
});
