import { IsoDateTime } from "@t3tools/contracts/baseSchemas";
import {
  PluginId,
  type PluginLogEntry,
  PluginScope,
  PluginSettingsValues,
  PluginSource,
} from "@t3tools/contracts/plugins";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

const REGISTRY_FILE_NAME = "registry.json";
const MAX_LOG_ENTRIES = 500;

export const PluginPersistedEntry = Schema.Struct({
  id: PluginId,
  source: PluginSource,
  installDir: Schema.String,
  enabled: Schema.Boolean,
  trusted: Schema.Boolean,
  scope: PluginScope,
  settings: PluginSettingsValues,
  projectSettings: Schema.Record(Schema.String, PluginSettingsValues),
  installedAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type PluginPersistedEntry = typeof PluginPersistedEntry.Type;

export const PluginPersistedRegistry = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(Schema.String, PluginPersistedEntry),
});
export type PluginPersistedRegistry = typeof PluginPersistedRegistry.Type;

export interface PluginKvEntry {
  readonly key: string;
  readonly value: unknown;
  readonly updatedAt: string;
}

export class PluginStoreError extends Schema.TaggedError<PluginStoreError>()("PluginStoreError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Plugin store operation "${this.operation}" failed.`;
  }
}

const decodeRegistryJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PluginPersistedRegistry),
);
const encodeRegistryJson = Schema.encodeEffect(fromJsonStringPretty(PluginPersistedRegistry));
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const EMPTY_REGISTRY: PluginPersistedRegistry = {
  version: 1,
  entries: {},
};

export class PluginStore extends Context.Service<
  PluginStore,
  {
    readonly loadRegistry: Effect.Effect<PluginPersistedRegistry, PluginStoreError>;
    readonly saveRegistry: (
      registry: PluginPersistedRegistry,
    ) => Effect.Effect<void, PluginStoreError>;
    readonly updateRegistry: (
      updater: (current: PluginPersistedRegistry) => PluginPersistedRegistry,
    ) => Effect.Effect<PluginPersistedRegistry, PluginStoreError>;
    readonly kvGet: (
      pluginId: PluginId,
      scopeKey: string,
      key: string,
    ) => Effect.Effect<Option.Option<unknown>, PluginStoreError>;
    readonly kvSet: (
      pluginId: PluginId,
      scopeKey: string,
      key: string,
      value: unknown,
    ) => Effect.Effect<void, PluginStoreError>;
    readonly kvDelete: (
      pluginId: PluginId,
      scopeKey: string,
      key: string,
    ) => Effect.Effect<void, PluginStoreError>;
    readonly kvList: (
      pluginId: PluginId,
      scopeKey: string,
      prefix?: string,
    ) => Effect.Effect<ReadonlyArray<PluginKvEntry>, PluginStoreError>;
    readonly kvClearPlugin: (pluginId: PluginId) => Effect.Effect<void, PluginStoreError>;
    readonly appendLog: (entry: PluginLogEntry) => Effect.Effect<void>;
    readonly listLogs: (
      pluginId?: PluginId,
      limit?: number,
    ) => Effect.Effect<ReadonlyArray<PluginLogEntry>>;
  }
>()("t3/plugins/PluginStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;

  // Maintained outside sequential DB migrations so Ambly's plugin_kv table never collides with upstream IDs.
  yield* sql`
    CREATE TABLE IF NOT EXISTS plugin_kv (
      plugin_id TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (plugin_id, scope_key, key)
    )
  `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "ensureSchema", cause })));
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_plugin_kv_plugin_scope
    ON plugin_kv (plugin_id, scope_key)
  `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "ensureSchema", cause })));

  const registryPath = path.join(config.pluginsStateDir, REGISTRY_FILE_NAME);
  const registryLock = yield* Semaphore.make(1);
  const logBuffer = yield* Ref.make<ReadonlyArray<PluginLogEntry>>([]);

  // Caller holds registryLock; encloses read inside public loadRegistry/updateRegistry spans.
  const readRegistryUnlocked = Effect.fnUntraced(function* () {
    const raw = yield* fs.readFileString(registryPath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeedNone,
      ),
      Effect.mapError((cause) => new PluginStoreError({ operation: "readRegistry", cause })),
    );
    if (Option.isNone(raw)) {
      return EMPTY_REGISTRY;
    }
    return yield* decodeRegistryJson(raw.value).pipe(
      Effect.mapError((cause) => new PluginStoreError({ operation: "decodeRegistry", cause })),
    );
  });

  // Caller holds registryLock; encloses atomic write inside saveRegistry/updateRegistry spans.
  const writeRegistryUnlocked = Effect.fnUntraced(function* (registry: PluginPersistedRegistry) {
    const encoded = yield* encodeRegistryJson(registry).pipe(
      Effect.mapError((cause) => new PluginStoreError({ operation: "encodeRegistry", cause })),
    );
    yield* writeFileStringAtomically({
      filePath: registryPath,
      contents: `${encoded}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.mapError((cause) => new PluginStoreError({ operation: "writeRegistry", cause })),
    );
  });

  const loadRegistry: PluginStore["Service"]["loadRegistry"] = readRegistryUnlocked().pipe(
    registryLock.withPermits(1),
    Effect.withSpan("PluginStore.loadRegistry"),
  );

  const saveRegistry: PluginStore["Service"]["saveRegistry"] = Effect.fn(
    "PluginStore.saveRegistry",
  )(
    function* (registry) {
      yield* writeRegistryUnlocked(registry);
    },
    (effect) => registryLock.withPermits(1)(effect),
  );

  const updateRegistry: PluginStore["Service"]["updateRegistry"] = Effect.fn(
    "PluginStore.updateRegistry",
  )(
    function* (updater) {
      const current = yield* readRegistryUnlocked();
      const next = updater(current);
      yield* writeRegistryUnlocked(next);
      return next;
    },
    (effect) => registryLock.withPermits(1)(effect),
  );

  const kvGet: PluginStore["Service"]["kvGet"] = Effect.fn("PluginStore.kvGet")(
    function* (pluginId, scopeKey, key) {
      const rows = yield* sql<{ readonly value_json: string }>`
      SELECT value_json
      FROM plugin_kv
      WHERE plugin_id = ${pluginId}
        AND scope_key = ${scopeKey}
        AND key = ${key}
      LIMIT 1
    `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "kvGet", cause })));
      const row = rows[0];
      if (row === undefined) {
        return Option.none<unknown>();
      }
      const decoded = yield* decodeUnknownJson(row.value_json).pipe(
        Effect.mapError((cause) => new PluginStoreError({ operation: "kvGetDecode", cause })),
      );
      return Option.some(decoded);
    },
  );

  const kvSet: PluginStore["Service"]["kvSet"] = Effect.fn("PluginStore.kvSet")(
    function* (pluginId, scopeKey, key, value) {
      const normalizedValue = value === undefined ? null : value;
      const valueJson = yield* encodeUnknownJson(normalizedValue).pipe(
        Effect.mapError((cause) => new PluginStoreError({ operation: "kvSetEncode", cause })),
      );
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
      INSERT INTO plugin_kv (plugin_id, scope_key, key, value_json, updated_at)
      VALUES (${pluginId}, ${scopeKey}, ${key}, ${valueJson}, ${updatedAt})
      ON CONFLICT(plugin_id, scope_key, key)
      DO UPDATE SET
        value_json = excluded.value_json,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "kvSet", cause })));
    },
  );

  const kvDelete: PluginStore["Service"]["kvDelete"] = Effect.fn("PluginStore.kvDelete")(
    function* (pluginId, scopeKey, key) {
      yield* sql`
        DELETE FROM plugin_kv
        WHERE plugin_id = ${pluginId}
          AND scope_key = ${scopeKey}
          AND key = ${key}
      `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "kvDelete", cause })));
    },
  );

  const kvList: PluginStore["Service"]["kvList"] = Effect.fn("PluginStore.kvList")(
    function* (pluginId, scopeKey, prefix) {
      const rows = yield* (
        prefix !== undefined && prefix.length > 0
          ? sql<{
              readonly key: string;
              readonly value_json: string;
              readonly updated_at: string;
            }>`
            SELECT key, value_json, updated_at
            FROM plugin_kv
            WHERE plugin_id = ${pluginId}
              AND scope_key = ${scopeKey}
              AND substr(key, 1, length(${prefix})) = ${prefix}
            ORDER BY key ASC
          `
          : sql<{
              readonly key: string;
              readonly value_json: string;
              readonly updated_at: string;
            }>`
            SELECT key, value_json, updated_at
            FROM plugin_kv
            WHERE plugin_id = ${pluginId}
              AND scope_key = ${scopeKey}
            ORDER BY key ASC
          `
      ).pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "kvList", cause })));

      return yield* Effect.forEach(
        rows,
        Effect.fnUntraced(function* (row) {
          const value = yield* decodeUnknownJson(row.value_json).pipe(
            Effect.mapError((cause) => new PluginStoreError({ operation: "kvListDecode", cause })),
          );
          return {
            key: row.key,
            value,
            updatedAt: row.updated_at,
          } satisfies PluginKvEntry;
        }),
      );
    },
  );

  const kvClearPlugin: PluginStore["Service"]["kvClearPlugin"] = Effect.fn(
    "PluginStore.kvClearPlugin",
  )(function* (pluginId) {
    yield* sql`
      DELETE FROM plugin_kv
      WHERE plugin_id = ${pluginId}
    `.pipe(Effect.mapError((cause) => new PluginStoreError({ operation: "kvClearPlugin", cause })));
  });

  // High-frequency log writes share the caller's span to avoid trace noise.
  const appendLog: PluginStore["Service"]["appendLog"] = Effect.fnUntraced(function* (entry) {
    yield* Ref.update(logBuffer, (entries) => {
      const next = [...entries, entry];
      return next.length > MAX_LOG_ENTRIES ? next.slice(next.length - MAX_LOG_ENTRIES) : next;
    });
  });

  const listLogs: PluginStore["Service"]["listLogs"] = Effect.fn("PluginStore.listLogs")(
    function* (pluginId, limit) {
      const entries = yield* Ref.get(logBuffer);
      const filtered =
        pluginId === undefined ? entries : entries.filter((entry) => entry.pluginId === pluginId);
      if (limit !== undefined && limit >= 0) {
        return limit === 0 ? [] : filtered.slice(-limit);
      }
      return filtered;
    },
  );

  return PluginStore.of({
    loadRegistry,
    saveRegistry,
    updateRegistry,
    kvGet,
    kvSet,
    kvDelete,
    kvList,
    kvClearPlugin,
    appendLog,
    listLogs,
  });
});

export const layer = Layer.effect(PluginStore, make);
