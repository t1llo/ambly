import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EventId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PluginDiscovery from "./PluginDiscovery.ts";
import * as PluginHttp from "./PluginHttp.ts";
import * as PluginMcpHttp from "./PluginMcpHttp.ts";
import * as PluginPushGate from "./PluginPushGate.ts";
import * as PluginRuntime from "./PluginRuntime.ts";
import * as PluginStore from "./PluginStore.ts";

const PROJECT_A = ProjectId.make("project-alpha");
const PROJECT_B = ProjectId.make("project-beta");
const THREAD_A = ThreadId.make("thread-alpha");
const THREAD_B = ThreadId.make("thread-beta");

const makePluginLayer = (baseDir: string, cwd: string) => {
  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    ServerConfig.layerTest(cwd, baseDir).pipe(Layer.provide(NodeServices.layer)),
  );
  const sqliteLayer = SqlitePersistence.layerMemory.pipe(Layer.provide(baseLayer));
  const storeLayer = PluginStore.layer.pipe(Layer.provide(sqliteLayer), Layer.provide(baseLayer));
  const projectFileLoaderLayer = T3ProjectFileLoader.layer.pipe(Layer.provide(baseLayer));
  const discoveryLayer = PluginDiscovery.layer.pipe(
    Layer.provide(projectFileLoaderLayer),
    Layer.provide(baseLayer),
  );
  const pushGateLayer = PluginPushGate.layer.pipe(Layer.provide(baseLayer));
  const runtimeLayer = PluginRuntime.layer.pipe(
    Layer.provide(storeLayer),
    Layer.provide(discoveryLayer),
    Layer.provide(pushGateLayer),
    Layer.provide(baseLayer),
  );
  return Layer.mergeAll(
    baseLayer,
    sqliteLayer,
    storeLayer,
    discoveryLayer,
    pushGateLayer,
    runtimeLayer,
  );
};

const writePluginPackage = Effect.fn("test.writePluginPackage")(function* (input: {
  readonly dir: string;
  readonly manifest: Record<string, unknown>;
  readonly serverCode?: string | undefined;
  readonly clientCode?: string | undefined;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(input.dir, { recursive: true });
  yield* fs.writeFileString(
    path.join(input.dir, "ambly-plugin.json"),
    JSON.stringify(input.manifest, null, 2),
  );
  if (input.serverCode !== undefined) {
    yield* fs.writeFileString(path.join(input.dir, "server.mjs"), input.serverCode);
  }
  if (input.clientCode !== undefined) {
    yield* fs.writeFileString(path.join(input.dir, "client.mjs"), input.clientCode);
  }
});

const withPluginTestEnv = <A, E>(
  body: Effect.Effect<
    A,
    E,
    | PluginRuntime.PluginRuntime
    | PluginDiscovery.PluginDiscovery
    | PluginPushGate.PluginPushGate
    | PluginStore.PluginStore
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | ChildProcessSpawner.ChildProcessSpawner
    | Scope.Scope
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "ambly-plugin-test-" }),
    );
    return yield* body.pipe(Effect.provide(makePluginLayer(baseDir, baseDir)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("PluginRuntime", () => {
  it.live("validates manifests and rejects path traversal and symlink escapes", () =>
    withPluginTestEnv(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const discovery = yield* PluginDiscovery.PluginDiscovery;
        const root = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ambly-discovery-test-" }),
        );

        const traversalDir = path.join(root, "traversal-plugin");
        yield* writePluginPackage({
          dir: traversalDir,
          manifest: {
            id: "traversal-plugin",
            name: "Traversal Plugin",
            version: "1.0.0",
            server: { entry: "../outside.mjs" },
          },
        });
        const traversalExit = yield* Effect.exit(discovery.readManifest(traversalDir));
        assert.isTrue(Exit.isFailure(traversalExit));

        const symlinkDir = path.join(root, "symlink-plugin");
        const outsideFile = path.join(root, "secret.mjs");
        yield* fs.writeFileString(outsideFile, "export function activate() {}");
        yield* writePluginPackage({
          dir: symlinkDir,
          manifest: {
            id: "symlink-plugin",
            name: "Symlink Plugin",
            version: "1.0.0",
            server: { entry: "escaped.mjs" },
          },
        });
        yield* fs.symlink(outsideFile, path.join(symlinkDir, "escaped.mjs"));
        const symlinkExit = yield* Effect.exit(discovery.readManifest(symlinkDir));
        assert.isTrue(Exit.isFailure(symlinkExit));

        const validDir = path.join(root, "valid-plugin");
        yield* writePluginPackage({
          dir: validDir,
          manifest: {
            id: "valid-plugin",
            name: "Valid Plugin",
            version: "1.2.3",
            server: { entry: "server.mjs" },
            client: { entry: "client.mjs" },
          },
          serverCode: "export function activate() {}",
          clientCode: "export default {};",
        });
        const validManifest = yield* discovery.readManifest(validDir);
        assert.strictEqual(validManifest.id, "valid-plugin");
        const rev1 = yield* discovery.computeClientRevision(validDir, validManifest);
        assert.isDefined(rev1);
        yield* fs.writeFileString(path.join(validDir, "client.mjs"), "export default { v: 2 };");
        const rev2 = yield* discovery.computeClientRevision(validDir, validManifest);
        assert.notStrictEqual(rev1, rev2);
      }),
    ),
  );

  it.live(
    "enforces global vs project-scoped activation across RPC, MCP, instructions, and push gates",
    () =>
      withPluginTestEnv(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const runtime = yield* PluginRuntime.PluginRuntime;
          const pushGate = yield* PluginPushGate.PluginPushGate;
          const srcRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ambly-scoped-src-" }),
          );
          const pluginDir = path.join(srcRoot, "scoped-plugin");
          yield* writePluginPackage({
            dir: pluginDir,
            manifest: {
              id: "scoped-plugin",
              name: "Scoped Plugin",
              version: "1.0.0",
              server: { entry: "server.mjs" },
            },
            serverCode: `
            export function activate(host) {
              host.rpc.handle("ping", (payload, ctx) => ({ pong: payload, projectId: ctx.projectId }));
              host.mcp.registerTool({
                name: "scoped_tool",
                description: "Scoped test tool",
                inputSchema: { type: "object", properties: { msg: { type: "string" } } },
                handler: (args, ctx) => ({ echoed: args.msg, projectId: ctx.projectId }),
              });
              host.agent.registerInstructions((ctx) => "Scoped rule for " + ctx.projectId);
              host.git.registerPushGate("scoped-gate", () => ({
                decision: "block",
                summary: "Blocked by scoped plugin",
              }));
            }
          `,
          });

          const record = yield* runtime.install({
            kind: "local-copy",
            sourcePath: pluginDir,
            scope: { kind: "projects", projectIds: [PROJECT_A] },
          });
          assert.strictEqual(record.status, "active");
          assert.deepStrictEqual(record.registeredMcpTools, ["scoped_tool"]);
          assert.deepStrictEqual(record.registeredPushGates, ["scoped-gate"]);

          // Project A is in scope: RPC, MCP, instructions, and push gate all run.
          const rpcA = yield* runtime.call({
            pluginId: PluginId.make("scoped-plugin"),
            method: "ping",
            payload: "hello",
            projectId: PROJECT_A,
          });
          assert.deepStrictEqual(rpcA.result, { pong: "hello", projectId: PROJECT_A });

          const mcpPluginsA = yield* runtime.getActiveMcpPluginIdsForProject(PROJECT_A);
          assert.strictEqual(mcpPluginsA.length, 1);
          const toolsA = yield* runtime.listMcpToolsForPlugin(
            PluginId.make("scoped-plugin"),
            PROJECT_A,
          );
          assert.strictEqual(toolsA.length, 1);
          const mcpCallA = yield* runtime.callMcpTool(
            PluginId.make("scoped-plugin"),
            "scoped_tool",
            { msg: "hi" },
            { projectId: PROJECT_A, threadId: THREAD_A, cwd: srcRoot },
          );
          assert.deepStrictEqual(mcpCallA, { echoed: "hi", projectId: PROJECT_A });

          const instructionsA = yield* runtime.resolveInstructionsForThread({
            projectId: PROJECT_A,
            threadId: THREAD_A,
            cwd: srcRoot,
          });
          assert.strictEqual(instructionsA.length, 1);
          assert.strictEqual(instructionsA[0]?.text, `Scoped rule for ${PROJECT_A}`);

          const gateA = yield* pushGate.evaluate({
            projectId: PROJECT_A,
            cwd: srcRoot,
            branch: "main",
            remote: "origin",
            refs: [],
            initiator: "manual",
            emitProgress: () => {},
          });
          assert.strictEqual(gateA.allowed, false);
          assert.strictEqual(gateA.blockingPluginId, "scoped-plugin");

          // Project B is out of scope: RPC fails, MCP/instructions empty, push gate allows.
          const rpcBExit = yield* Effect.exit(
            runtime.call({
              pluginId: PluginId.make("scoped-plugin"),
              method: "ping",
              payload: "hello",
              projectId: PROJECT_B,
            }),
          );
          assert.isTrue(Exit.isFailure(rpcBExit));

          const mcpPluginsB = yield* runtime.getActiveMcpPluginIdsForProject(PROJECT_B);
          assert.strictEqual(mcpPluginsB.length, 0);
          const toolsB = yield* runtime.listMcpToolsForPlugin(
            PluginId.make("scoped-plugin"),
            PROJECT_B,
          );
          assert.strictEqual(toolsB.length, 0);
          const mcpCallBExit = yield* Effect.exit(
            runtime.callMcpTool(
              PluginId.make("scoped-plugin"),
              "scoped_tool",
              { msg: "hi" },
              { projectId: PROJECT_B, threadId: THREAD_B, cwd: srcRoot },
            ),
          );
          assert.isTrue(Exit.isFailure(mcpCallBExit));

          const instructionsB = yield* runtime.resolveInstructionsForThread({
            projectId: PROJECT_B,
            threadId: THREAD_B,
            cwd: srcRoot,
          });
          assert.strictEqual(instructionsB.length, 0);

          const gateB = yield* pushGate.evaluate({
            projectId: PROJECT_B,
            cwd: srcRoot,
            branch: "main",
            remote: "origin",
            refs: [],
            initiator: "manual",
            emitProgress: () => {},
          });
          assert.strictEqual(gateB.allowed, true);
          assert.strictEqual(gateB.results.length, 0);

          // Switching scope to global activates project B immediately.
          yield* runtime.updateConfig({
            pluginId: PluginId.make("scoped-plugin"),
            scope: { kind: "global" },
          });
          const rpcBAfterGlobal = yield* runtime.call({
            pluginId: PluginId.make("scoped-plugin"),
            method: "ping",
            payload: "now-global",
            projectId: PROJECT_B,
          });
          assert.deepStrictEqual(rpcBAfterGlobal.result, {
            pong: "now-global",
            projectId: PROJECT_B,
          });
        }),
      ),
  );

  it.live(
    "hot-reloads edited server modules, runs previous disposers, and preserves SQLite plugin_kv",
    () =>
      withPluginTestEnv(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const runtime = yield* PluginRuntime.PluginRuntime;
          const store = yield* PluginStore.PluginStore;
          const srcRoot = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ambly-reload-src-" }),
          );
          const pluginDir = path.join(srcRoot, "hot-plugin");
          const disposeMarkerPath = path.join(srcRoot, "disposed.txt");

          yield* writePluginPackage({
            dir: pluginDir,
            manifest: {
              id: "hot-plugin",
              name: "Hot Plugin",
              version: "1.0.0",
              server: { entry: "server.mjs" },
            },
            serverCode: `
            import * as fs from "node:fs";
            export async function activate(host) {
              host.rpc.handle("version", () => "v1");
              host.rpc.handle("kvSet", async ({ key, value }) => {
                await host.storage.set(key, value);
                return true;
              });
              host.rpc.handle("kvGet", async ({ key }) => host.storage.get(key));
              host.rpc.handle("kvList", async ({ prefix }) => host.storage.list(prefix));
              return () => {
                fs.writeFileSync(${JSON.stringify(disposeMarkerPath)}, "disposed-v1");
              };
            }
          `,
          });

          const installed = yield* runtime.install({
            kind: "local-link",
            sourcePath: pluginDir,
            scope: { kind: "global" },
          });
          assert.strictEqual(installed.status, "active");
          const pluginId = PluginId.make("hot-plugin");

          const v1 = yield* runtime.call({ pluginId, method: "version" });
          assert.strictEqual(v1.result, "v1");

          yield* runtime.call({
            pluginId,
            method: "kvSet",
            payload: { key: "prefs:theme", value: { mode: "dark", count: 42 } },
          });
          yield* runtime.call({
            pluginId,
            method: "kvSet",
            payload: { key: "other:flag", value: true },
          });

          // Edit server.mjs in-place and reload.
          yield* fs.writeFileString(
            path.join(pluginDir, "server.mjs"),
            `
            export function activate(host) {
              host.rpc.handle("version", () => "v2");
              host.rpc.handle("kvGet", async ({ key }) => host.storage.get(key));
              host.rpc.handle("kvList", async ({ prefix }) => host.storage.list(prefix));
            }
          `,
          );

          const reloadedSnapshot = yield* runtime.reload({ pluginId });
          const reloadedRecord = reloadedSnapshot.plugins.find((entry) => entry.id === pluginId);
          assert.isDefined(reloadedRecord);
          assert.strictEqual(reloadedRecord.status, "active");
          assert.isTrue(reloadedRecord.revision > installed.revision);

          // Previous activation disposer ran cleanly.
          assert.strictEqual(yield* fs.readFileString(disposeMarkerPath), "disposed-v1");

          // Updated server code is live and SQLite KV persisted across reload.
          const v2 = yield* runtime.call({ pluginId, method: "version" });
          assert.strictEqual(v2.result, "v2");

          const persistedVal = yield* runtime.call({
            pluginId,
            method: "kvGet",
            payload: { key: "prefs:theme" },
          });
          assert.deepStrictEqual(persistedVal.result, { mode: "dark", count: 42 });

          const listed = yield* runtime.call({
            pluginId,
            method: "kvList",
            payload: { prefix: "prefs:" },
          });
          const entries = listed.result as ReadonlyArray<PluginStore.PluginKvEntry>;
          assert.strictEqual(entries.length, 1);
          assert.strictEqual(entries[0]?.key, "prefs:theme");

          // Uninstalling a local-link plugin removes the link and clears KV, but keeps source files.
          yield* runtime.uninstall({ pluginId });
          assert.isTrue(yield* fs.exists(path.join(pluginDir, "ambly-plugin.json")));
          const remainingKv = yield* store.kvList(pluginId, "global");
          assert.strictEqual(remainingKv.length, 0);
        }),
      ),
  );

  it.live(
    "evaluates push gates (allow and block) and installs/uninstalls pre-push hook cleanly",
    () =>
      withPluginTestEnv(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const pushGate = yield* PluginPushGate.PluginPushGate;

          const gatePluginId = PluginId.make("gate-tester");
          let mode: "allow" | "block" = "allow";
          const disposeGate = pushGate.registerGate(
            gatePluginId,
            "check-main",
            (ctx) =>
              mode === "allow"
                ? { decision: "allow", summary: `Allowed push to ${ctx.branch ?? "unknown"}` }
                : {
                    decision: "block",
                    summary: "Blocked unsafe push",
                    findings: [{ severity: "critical", message: "Critical finding detected" }],
                  },
            () => true,
          );

          const allowed = yield* pushGate.evaluate({
            projectId: PROJECT_A,
            cwd: "/tmp",
            branch: "feat/test",
            remote: "origin",
            refs: [],
            initiator: "ui",
            emitProgress: () => {},
          });
          assert.strictEqual(allowed.allowed, true);
          assert.strictEqual(allowed.results.length, 1);

          mode = "block";
          const blocked = yield* pushGate.evaluate({
            projectId: PROJECT_A,
            cwd: "/tmp",
            branch: "main",
            remote: "origin",
            refs: [],
            initiator: "ui",
            emitProgress: () => {},
          });
          assert.strictEqual(blocked.allowed, false);
          assert.strictEqual(blocked.blockingPluginId, gatePluginId);
          assert.strictEqual(blocked.results[0]?.result.findings?.length, 1);
          disposeGate();

          assert.isTrue(pushGate.verifyHookToken(pushGate.hookToken));
          assert.isFalse(pushGate.verifyHookToken("invalid-token"));

          // Exercise pre-push hook install/backup/restore in an isolated git repo.
          const repoDir = yield* fs.realPath(
            yield* fs.makeTempDirectoryScoped({ prefix: "ambly-git-hook-test-" }),
          );
          const initExit = yield* Effect.scoped(
            spawner
              .spawn(ChildProcess.make("git", ["init"], { cwd: repoDir, stdin: "ignore" }))
              .pipe(Effect.flatMap((child) => child.exitCode)),
          );
          assert.strictEqual(initExit, 0);

          const existingHookPath = path.join(repoDir, ".git", "hooks", "pre-push");
          yield* fs.makeDirectory(path.dirname(existingHookPath), { recursive: true });
          yield* fs.writeFileString(existingHookPath, "#!/usr/bin/env sh\necho existing\n");

          const installedStatus = yield* pushGate.installPrePushHook(
            repoDir,
            "http://127.0.0.1:3773",
          );
          assert.strictEqual(installedStatus.installed, true);
          assert.strictEqual(installedStatus.hasPreviousHook, true);

          const uninstalledStatus = yield* pushGate.uninstallPrePushHook(repoDir);
          assert.strictEqual(uninstalledStatus.installed, false);
          assert.strictEqual(uninstalledStatus.hasPreviousHook, false);
          assert.strictEqual(
            yield* fs.readFileString(existingHookPath),
            "#!/usr/bin/env sh\necho existing\n",
          );
        }),
      ),
  );

  it.live(
    "serves plugin assets, blocks traversal, and authenticates git-push-gate over PluginHttp",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ambly-plugin-http-test-" }),
        );
        const srcRoot = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "ambly-plugin-http-src-" }),
        );
        const pluginDir = path.join(srcRoot, "http-plugin");
        yield* writePluginPackage({
          dir: pluginDir,
          manifest: {
            id: "http-plugin",
            name: "HTTP Plugin",
            version: "1.0.0",
            server: { entry: "server.mjs" },
            client: { entry: "client.mjs" },
          },
          serverCode: `
            export function activate(host) {
              host.git.registerPushGate("block-main", (ctx) =>
                ctx.branch === "main"
                  ? { decision: "block", summary: "Do not push main directly" }
                  : { decision: "allow", summary: "Branch allowed" },
              );
            }
          `,
          clientCode: 'export const marker = "plugin-client-ok";',
        });
        yield* fs.writeFileString(path.join(baseDir, "outside.txt"), "top-secret");

        const pluginLayer = makePluginLayer(baseDir, baseDir);
        const authLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(pluginLayer),
        );
        const services = yield* Layer.build(
          HttpRouter.serve(PluginHttp.layer, { disableListenLog: true }).pipe(
            Layer.provideMerge(NodeHttpServer.layerTest),
            Layer.provideMerge(authLayer),
            Layer.provideMerge(pluginLayer),
          ),
        );
        const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
        const runtime = Context.get(services, PluginRuntime.PluginRuntime);
        const pushGate = Context.get(services, PluginPushGate.PluginPushGate);
        const client = Context.get(services, HttpClient.HttpClient);
        const session = yield* auth.issueSession({
          subject: "test-user",
          scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
        });

        yield* runtime.install({
          kind: "local-copy",
          sourcePath: pluginDir,
          scope: { kind: "global" },
        });

        // Asset serving requires auth, serves JS with ETag, and supports 304 conditional requests.
        const unauthRes = yield* client.execute(
          HttpClientRequest.get("/api/plugins/http-plugin/assets/client.mjs"),
        );
        assert.strictEqual(unauthRes.status, 401);

        const assetRes = yield* client.execute(
          HttpClientRequest.get("/api/plugins/http-plugin/assets/client.mjs").pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
          ),
        );
        assert.strictEqual(assetRes.status, 200);
        assert.include(assetRes.headers["content-type"] ?? "", "text/javascript");
        const etag = assetRes.headers.etag;
        assert.isDefined(etag);
        assert.strictEqual(yield* assetRes.text, 'export const marker = "plugin-client-ok";');

        const notModifiedRes = yield* client.execute(
          HttpClientRequest.get("/api/plugins/http-plugin/assets/client.mjs").pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
            HttpClientRequest.setHeader("if-none-match", etag),
          ),
        );
        assert.strictEqual(notModifiedRes.status, 304);

        // Percent-encoded path traversal is blocked.
        const traversalRes = yield* client.execute(
          HttpClientRequest.get("/api/plugins/http-plugin/assets/..%2F..%2Foutside.txt").pipe(
            HttpClientRequest.setHeader("authorization", `Bearer ${session.token}`),
          ),
        );
        assert.strictEqual(traversalRes.status, 404);

        // Git push gate rejects Origin header and invalid/missing hook tokens.
        const originRes = yield* client.execute(
          HttpClientRequest.post("/api/plugins/git-push-gate").pipe(
            HttpClientRequest.setHeader("origin", "https://evil.example"),
            HttpClientRequest.setHeader(
              PluginPushGate.AMBLY_PUSH_GATE_TOKEN_HEADER,
              pushGate.hookToken,
            ),
            HttpClientRequest.bodyJsonUnsafe({
              cwd: baseDir,
              branch: "main",
              remote: "origin",
              refs: [],
            }),
          ),
        );
        assert.strictEqual(originRes.status, 403);

        const badTokenRes = yield* client.execute(
          HttpClientRequest.post("/api/plugins/git-push-gate").pipe(
            HttpClientRequest.setHeader(PluginPushGate.AMBLY_PUSH_GATE_TOKEN_HEADER, "wrong-token"),
            HttpClientRequest.bodyJsonUnsafe({
              cwd: baseDir,
              branch: "main",
              remote: "origin",
              refs: [],
            }),
          ),
        );
        assert.strictEqual(badTokenRes.status, 401);

        const blockedRes = yield* client.execute(
          HttpClientRequest.post("/api/plugins/git-push-gate").pipe(
            HttpClientRequest.setHeader(
              PluginPushGate.AMBLY_PUSH_GATE_TOKEN_HEADER,
              pushGate.hookToken,
            ),
            HttpClientRequest.bodyJsonUnsafe({
              cwd: baseDir,
              branch: "main",
              remote: "origin",
              refs: [],
            }),
          ),
        );
        assert.strictEqual(blockedRes.status, 200);
        const blockedBody = (yield* blockedRes.json) as {
          readonly allowed: boolean;
          readonly blockingPluginId?: string;
        };
        assert.strictEqual(blockedBody.allowed, false);
        assert.strictEqual(blockedBody.blockingPluginId, "http-plugin");

        const allowedRes = yield* client.execute(
          HttpClientRequest.post("/api/plugins/git-push-gate").pipe(
            HttpClientRequest.setHeader(
              PluginPushGate.AMBLY_PUSH_GATE_TOKEN_HEADER,
              pushGate.hookToken,
            ),
            HttpClientRequest.bodyJsonUnsafe({
              cwd: baseDir,
              branch: "feat/ok",
              remote: "origin",
              refs: [],
            }),
          ),
        );
        assert.strictEqual(allowedRes.status, 200);
        const allowedBody = (yield* allowedRes.json) as {
          readonly allowed: boolean;
        };
        assert.strictEqual(allowedBody.allowed, true);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("handles PluginMcpHttp initialize, tools/list, and tools/call scoped to project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "ambly-plugin-mcp-test-" }),
      );
      const srcRoot = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "ambly-plugin-mcp-src-" }),
      );
      const pluginDir = path.join(srcRoot, "mcp-plugin");
      yield* writePluginPackage({
        dir: pluginDir,
        manifest: {
          id: "mcp-plugin",
          name: "MCP Plugin",
          version: "2.3.4",
          server: { entry: "server.mjs" },
        },
        serverCode: `
          export function activate(host) {
            host.mcp.registerTool({
              name: "greet",
              description: "Greet a user",
              inputSchema: {
                type: "object",
                properties: { name: { type: "string" } },
                required: ["name"],
              },
              handler: (args, ctx) => ({
                greeting: "hello " + args.name,
                projectId: ctx.projectId,
                threadId: ctx.threadId,
              }),
            });
          }
        `,
      });

      const pluginLayer = makePluginLayer(baseDir, baseDir);
      const providerId = ProviderInstanceId.make("codex");
      const serverEnvLayer = ServerEnvironment.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(pluginLayer),
      );
      const projectionLayer = ProjectionStore.layer.pipe(Layer.provide(pluginLayer));
      const mcpRegistryLayer = McpSessionRegistry.layer.pipe(
        Layer.provide(serverEnvLayer),
        Layer.provide(pluginLayer),
      );

      const services = yield* Layer.build(
        HttpRouter.serve(PluginMcpHttp.layer, { disableListenLog: true }).pipe(
          Layer.provideMerge(mcpRegistryLayer),
          Layer.provideMerge(projectionLayer),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(pluginLayer),
        ),
      );
      const runtime = Context.get(services, PluginRuntime.PluginRuntime);
      const registry = Context.get(services, McpSessionRegistry.McpSessionRegistry);
      const projectionStore = Context.get(services, ProjectionStore.ProjectionStoreV2);
      const client = Context.get(services, HttpClient.HttpClient);

      const now = yield* DateTime.now;
      for (const [threadId, projectId] of [
        [THREAD_A, PROJECT_A],
        [THREAD_B, PROJECT_B],
      ] as const) {
        yield* projectionStore.apply({
          id: EventId.make(`event:create:${threadId}`),
          type: "thread.created",
          threadId,
          occurredAt: now,
          payload: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId,
            title: `Thread ${threadId}`,
            providerInstanceId: providerId,
            modelSelection: {
              instanceId: providerId,
              model: "gpt-5.4",
            },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: baseDir,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: null,
              relationshipToParent: null,
              rootThreadId: threadId,
            },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        });
      }

      const tokenA = (yield* registry.issue({
        threadId: THREAD_A,
        providerInstanceId: providerId,
      })).config.authorizationHeader.slice("Bearer ".length);
      const tokenB = (yield* registry.issue({
        threadId: THREAD_B,
        providerInstanceId: providerId,
      })).config.authorizationHeader.slice("Bearer ".length);

      yield* runtime.install({
        kind: "local-copy",
        sourcePath: pluginDir,
        scope: { kind: "projects", projectIds: [PROJECT_A] },
      });

      const postMcp = (
        token: string | null,
        body: unknown,
        extraHeaders?: Record<string, string>,
      ) => {
        let request = HttpClientRequest.post("/mcp/plugins/mcp-plugin").pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
        );
        if (token !== null) {
          request = HttpClientRequest.setHeader(request, "authorization", `Bearer ${token}`);
        }
        if (extraHeaders !== undefined) {
          request = HttpClientRequest.setHeaders(request, extraHeaders);
        }
        return client.execute(request);
      };

      // Missing bearer -> 401; browser Origin -> 403.
      assert.strictEqual(
        (yield* postMcp(null, { jsonrpc: "2.0", id: 0, method: "initialize" })).status,
        401,
      );
      assert.strictEqual(
        (yield* postMcp(
          tokenA,
          { jsonrpc: "2.0", id: 0, method: "initialize" },
          { origin: "https://evil.example" },
        )).status,
        403,
      );

      // initialize returns plugin serverInfo and tool capability.
      const initRes = yield* postMcp(tokenA, {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      });
      assert.strictEqual(initRes.status, 200);
      const initJson = (yield* initRes.json) as {
        readonly result: {
          readonly serverInfo: { readonly name: string; readonly version: string };
          readonly capabilities: { readonly tools: { readonly listChanged: boolean } };
        };
      };
      assert.strictEqual(initJson.result.serverInfo.name, "ambly-plugin-mcp-plugin");
      assert.strictEqual(initJson.result.serverInfo.version, "2.3.4");
      assert.strictEqual(initJson.result.capabilities.tools.listChanged, true);

      // tools/list returns greet for in-scope project A and empty list for out-of-scope project B.
      const listARes = yield* postMcp(tokenA, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
      });
      const listAJson = (yield* listARes.json) as {
        readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      assert.deepStrictEqual(
        listAJson.result.tools.map((t) => t.name),
        ["greet"],
      );

      const listBRes = yield* postMcp(tokenB, {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/list",
      });
      const listBJson = (yield* listBRes.json) as {
        readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
      };
      assert.deepStrictEqual(listBJson.result.tools, []);

      // tools/call succeeds for project A and returns isError=true for out-of-scope project B.
      const callARes = yield* postMcp(tokenA, {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Ambly" } },
      });
      const callAJson = (yield* callARes.json) as {
        readonly result: {
          readonly isError?: boolean;
          readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>;
        };
      };
      assert.isUndefined(callAJson.result.isError);
      assert.deepStrictEqual(JSON.parse(callAJson.result.content[0]?.text ?? "null"), {
        greeting: "hello Ambly",
        projectId: PROJECT_A,
        threadId: THREAD_A,
      });

      const callBRes = yield* postMcp(tokenB, {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: { name: "greet", arguments: { name: "Ambly" } },
      });
      const callBJson = (yield* callBRes.json) as {
        readonly result: { readonly isError?: boolean };
      };
      assert.strictEqual(callBJson.result.isError, true);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
