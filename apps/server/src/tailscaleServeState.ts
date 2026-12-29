import { PortSchema } from "@t3tools/contracts/baseSchemas";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { repointStaleTailscaleServe } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const PersistedTailscaleServeState = Schema.Struct({
  version: Schema.Literal(1),
  servePort: PortSchema,
  localHost: Schema.String,
  localPort: PortSchema,
});
export type PersistedTailscaleServeState = typeof PersistedTailscaleServeState.Type;

class TailscaleServeStateError extends Schema.TaggedError<TailscaleServeStateError>()(
  "TailscaleServeStateError",
  {
    operation: Schema.Literals(["persist", "read", "decode", "clear"]),
    statePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} Tailscale Serve state at ${this.statePath}.`;
  }
}

const decodePersistedTailscaleServeState = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PersistedTailscaleServeState),
);

const normalizeHost = (host: string): string => host.replace(/^\[|\]$/gu, "").toLowerCase();

export const persistTailscaleServeState = (input: {
  readonly path: string;
  readonly state: PersistedTailscaleServeState;
}) =>
  writeFileStringAtomically({
    filePath: input.path,
    contents: `${JSON.stringify(input.state)}\n`,
  }).pipe(
    Effect.mapError(
      (cause) =>
        new TailscaleServeStateError({
          operation: "persist",
          statePath: input.path,
          cause,
        }),
    ),
  );

const clearPersistedTailscaleServeState = Effect.fn(
  "tailscaleServeState.clearPersistedTailscaleServeState",
)(function* (path: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.remove(path, { force: true }).pipe(
    Effect.mapError(
      (cause) =>
        new TailscaleServeStateError({
          operation: "clear",
          statePath: path,
          cause,
        }),
    ),
    Effect.catchTags({
      TailscaleServeStateError: (error) =>
        Effect.logWarning(error.message).pipe(
          Effect.annotateLogs({
            operation: error.operation,
            statePath: error.statePath,
            cause: error,
          }),
        ),
    }),
  );
});

export const readPersistedTailscaleServeState = Effect.fn(
  "tailscaleServeState.readPersistedTailscaleServeState",
)(
  function* (path: string) {
    const fs = yield* FileSystem.FileSystem;
    const raw = yield* fs.readFileString(path).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new TailscaleServeStateError({
                  operation: "read",
                  statePath: path,
                  cause,
                }),
              ),
        onSuccess: (contents) => Effect.succeedSome(contents),
      }),
    );
    if (Option.isNone(raw)) {
      return Option.none<PersistedTailscaleServeState>();
    }
    const trimmed = raw.value.trim();
    if (trimmed.length === 0) {
      return Option.none<PersistedTailscaleServeState>();
    }
    return yield* decodePersistedTailscaleServeState(trimmed).pipe(
      Effect.asSome,
      Effect.mapError(
        (cause) =>
          new TailscaleServeStateError({
            operation: "decode",
            statePath: path,
            cause,
          }),
      ),
    );
  },
  Effect.catchTags({
    TailscaleServeStateError: (error) =>
      Effect.logWarning(error.message).pipe(
        Effect.annotateLogs({
          operation: error.operation,
          statePath: error.statePath,
          cause: error,
        }),
        Effect.as(Option.none<PersistedTailscaleServeState>()),
      ),
  }),
);

/**
 * Keeps a persistent Tailscale Serve route created by `pair --tailscale` synced when the server
 * restarts on a different local port, without touching routes owned by other apps or re-enabling
 * routes the user turned off.
 */
export const reconcilePersistedTailscaleServe = Effect.fn(
  "tailscaleServeState.reconcilePersistedTailscaleServe",
)(function* (input: {
  readonly statePath: string;
  readonly localHost: string;
  readonly localPort: number;
}) {
  const saved = yield* readPersistedTailscaleServeState(input.statePath);
  if (Option.isNone(saved)) {
    return;
  }
  const previous = saved.value;
  if (
    previous.localPort === input.localPort &&
    normalizeHost(previous.localHost) === normalizeHost(input.localHost)
  ) {
    return;
  }

  const outcome = yield* repointStaleTailscaleServe({
    servePort: previous.servePort,
    previousTarget: { host: previous.localHost, port: previous.localPort },
    localPort: input.localPort,
    localHost: input.localHost,
  });

  const nextState: PersistedTailscaleServeState = {
    version: 1,
    servePort: previous.servePort,
    localHost: input.localHost,
    localPort: input.localPort,
  };

  switch (outcome) {
    case "repointed":
      yield* persistTailscaleServeState({ path: input.statePath, state: nextState }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to update persisted Tailscale Serve state", { cause }),
        ),
      );
      yield* Effect.logInfo("Updated Tailscale Serve route after local port change", {
        servePort: previous.servePort,
        previousPort: previous.localPort,
        localPort: input.localPort,
      });
      return;
    case "already-current":
      yield* persistTailscaleServeState({ path: input.statePath, state: nextState }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to update persisted Tailscale Serve state", { cause }),
        ),
      );
      return;
    case "removed":
    case "other-holder":
      yield* clearPersistedTailscaleServeState(input.statePath);
      return;
    case "previous-still-live":
    case "unreadable":
      yield* Effect.logWarning("Left persisted Tailscale Serve route unchanged", {
        outcome,
        servePort: previous.servePort,
        previousPort: previous.localPort,
        localPort: input.localPort,
      });
      return;
  }
});
