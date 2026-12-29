import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  persistTailscaleServeState,
  readPersistedTailscaleServeState,
  reconcilePersistedTailscaleServe,
} from "./tailscaleServeState.ts";

const encoder = new TextEncoder();
const tailscaleStatusJson = `{"Self":{"DNSName":"mini.tail.ts.net.","CapMap":{"https":null}}}`;

function makeMockTailscaleLayer(input: {
  readonly getRoot: () => string | null;
  readonly setRoot: (next: string | null) => void;
  readonly calls: Array<ReadonlyArray<string>>;
  readonly livePorts: ReadonlySet<number>;
  readonly unreadableStatus?: boolean;
}) {
  const spawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
      input.calls.push(args);
      let stdout = "";
      let code = 0;
      if (args[0] === "status") {
        stdout = tailscaleStatusJson;
      } else if (args[1] === "status") {
        if (input.unreadableStatus) {
          code = 1;
        } else {
          const root = input.getRoot();
          stdout =
            root === null
              ? "{}"
              : JSON.stringify({
                  TCP: { "443": { HTTPS: true } },
                  Web: {
                    "mini.tail.ts.net:443": {
                      Handlers: { "/": { Proxy: root } },
                    },
                  },
                });
        }
      } else {
        input.setRoot(args[args.length - 1] ?? null);
      }
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(code)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(code),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.make(encoder.encode(stdout)),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    }),
  );
  const net = Layer.succeed(NetService.NetService, {
    ...NetService.make(),
    hasListenerOnHost: (port) => Effect.succeed(input.livePorts.has(port)),
  });
  return Layer.mergeAll(NodeServices.layer, spawner, net);
}

describe("tailscaleServeState", () => {
  it.effect(
    "does not invoke tailscale when no state file exists or when the port is unchanged",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ts-state-" });
        const statePath = path.join(dir, "tailscale-serve.json");
        const calls: Array<ReadonlyArray<string>> = [];
        let root: string | null = "http://127.0.0.1:3773";
        const layer = makeMockTailscaleLayer({
          getRoot: () => root,
          setRoot: (next) => {
            root = next;
          },
          calls,
          livePorts: new Set([3773]),
        });

        yield* reconcilePersistedTailscaleServe({
          statePath,
          localHost: "127.0.0.1",
          localPort: 3773,
        }).pipe(Effect.provide(layer));
        assert.deepEqual(calls, []);

        yield* persistTailscaleServeState({
          path: statePath,
          state: { version: 1, servePort: 443, localHost: "127.0.0.1", localPort: 3773 },
        });
        yield* reconcilePersistedTailscaleServe({
          statePath,
          localHost: "127.0.0.1",
          localPort: 3773,
        }).pipe(Effect.provide(layer));
        assert.deepEqual(calls, []);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("repoints a stale route after a port change and updates the persisted port", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ts-state-" });
      const statePath = path.join(dir, "tailscale-serve.json");
      yield* persistTailscaleServeState({
        path: statePath,
        state: { version: 1, servePort: 443, localHost: "127.0.0.1", localPort: 3774 },
      });

      const calls: Array<ReadonlyArray<string>> = [];
      let root: string | null = "http://127.0.0.1:3774";
      const layer = makeMockTailscaleLayer({
        getRoot: () => root,
        setRoot: (next) => {
          root = next;
        },
        calls,
        livePorts: new Set([3773]),
      });

      yield* reconcilePersistedTailscaleServe({
        statePath,
        localHost: "127.0.0.1",
        localPort: 3773,
      }).pipe(Effect.provide(layer));

      assert.equal(root, "http://127.0.0.1:3773");
      const saved = yield* readPersistedTailscaleServeState(statePath);
      assert.isTrue(Option.isSome(saved));
      if (Option.isSome(saved)) {
        assert.deepEqual(saved.value, {
          version: 1,
          servePort: 443,
          localHost: "127.0.0.1",
          localPort: 3773,
        });
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("clears persisted state without re-enabling when the user turned Serve off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ts-state-" });
      const statePath = path.join(dir, "tailscale-serve.json");
      yield* persistTailscaleServeState({
        path: statePath,
        state: { version: 1, servePort: 443, localHost: "127.0.0.1", localPort: 3774 },
      });

      const calls: Array<ReadonlyArray<string>> = [];
      let root: string | null = null;
      const layer = makeMockTailscaleLayer({
        getRoot: () => root,
        setRoot: (next) => {
          root = next;
        },
        calls,
        livePorts: new Set([3773]),
      });

      yield* reconcilePersistedTailscaleServe({
        statePath,
        localHost: "127.0.0.1",
        localPort: 3773,
      }).pipe(Effect.provide(layer));

      assert.isNull(root);
      assert.isTrue(Option.isNone(yield* readPersistedTailscaleServeState(statePath)));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves persisted state when tailscale status is temporarily unreadable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ts-state-" });
      const statePath = path.join(dir, "tailscale-serve.json");
      yield* persistTailscaleServeState({
        path: statePath,
        state: { version: 1, servePort: 443, localHost: "127.0.0.1", localPort: 3774 },
      });

      const calls: Array<ReadonlyArray<string>> = [];
      let root: string | null = "http://127.0.0.1:3774";
      const layer = makeMockTailscaleLayer({
        getRoot: () => root,
        setRoot: (next) => {
          root = next;
        },
        calls,
        livePorts: new Set([3773]),
        unreadableStatus: true,
      });

      yield* reconcilePersistedTailscaleServe({
        statePath,
        localHost: "127.0.0.1",
        localPort: 3773,
      }).pipe(Effect.provide(layer));

      const saved = yield* readPersistedTailscaleServeState(statePath);
      assert.isTrue(Option.isSome(saved));
      if (Option.isSome(saved)) {
        assert.equal(saved.value.localPort, 3774);
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
