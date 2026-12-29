import { PluginManifest } from "@t3tools/contracts/plugins";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const BUILTIN_MANIFEST_FILE_NAME = "ambly-plugin.json";
const builtinPluginsDirOverride = Config.String("T3CODE_BUILTIN_PLUGINS_DIR").pipe(Config.option);

const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest));

export interface BuiltinPluginEntry {
  readonly builtinId: string;
  readonly dir: string;
  readonly manifest: PluginManifest;
}

const resolveBuiltinPluginsDir = Effect.fn("BuiltinPlugins.resolveDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const override = yield* builtinPluginsDirOverride.pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const trimmedOverride = Option.getOrUndefined(override)?.trim();
  const candidates = [
    ...(trimmedOverride !== undefined && trimmedOverride.length > 0
      ? [path.resolve(trimmedOverride)]
      : []),
    path.resolve(import.meta.dirname, "builtin-plugins"),
    path.resolve(import.meta.dirname, "..", "builtin-plugins"),
    path.resolve(import.meta.dirname, "examples", "plugins"),
    path.resolve(import.meta.dirname, "..", "examples", "plugins"),
    path.resolve(import.meta.dirname, "..", "..", "examples", "plugins"),
    path.resolve(import.meta.dirname, "..", "..", "..", "examples", "plugins"),
    path.resolve(import.meta.dirname, "..", "..", "..", "..", "examples", "plugins"),
  ];

  for (const candidate of candidates) {
    const stat = yield* fs.stat(candidate).pipe(Effect.orElseSucceed(() => null));
    if (stat?.type === "Directory") {
      return Option.some(candidate);
    }
  }
  return Option.none<string>();
});

const readBuiltinEntry = Effect.fn("BuiltinPlugins.readEntry")(function* (
  rootDir: string,
  builtinId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (
    builtinId.length === 0 ||
    builtinId.startsWith(".") ||
    builtinId.includes("/") ||
    builtinId.includes("\\")
  ) {
    return Option.none<BuiltinPluginEntry>();
  }
  const dir = path.join(rootDir, builtinId);
  const stat = yield* fs.stat(dir).pipe(Effect.orElseSucceed(() => null));
  if (stat?.type !== "Directory") {
    return Option.none<BuiltinPluginEntry>();
  }
  const manifestPath = path.join(dir, BUILTIN_MANIFEST_FILE_NAME);
  const raw = yield* fs.readFileString(manifestPath).pipe(Effect.orElseSucceed(() => null));
  if (raw === null) {
    return Option.none<BuiltinPluginEntry>();
  }
  const manifest = yield* decodeManifestJson(raw).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<PluginManifest>()),
  );
  if (Option.isNone(manifest)) {
    return Option.none<BuiltinPluginEntry>();
  }
  return Option.some<BuiltinPluginEntry>({
    builtinId,
    dir,
    manifest: manifest.value,
  });
});

export const listBuiltinPlugins = Effect.fn("BuiltinPlugins.listBuiltinPlugins")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const rootDir = yield* resolveBuiltinPluginsDir();
  if (Option.isNone(rootDir)) {
    return [] as ReadonlyArray<BuiltinPluginEntry>;
  }
  const names = yield* fs
    .readDirectory(rootDir.value)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
  const sortedNames = [...names].toSorted((left, right) => left.localeCompare(right));
  const results: Array<BuiltinPluginEntry> = [];
  for (const name of sortedNames) {
    const entry = yield* readBuiltinEntry(rootDir.value, name);
    if (Option.isSome(entry)) {
      results.push(entry.value);
    }
  }
  return results as ReadonlyArray<BuiltinPluginEntry>;
});

export const findBuiltinPlugin = Effect.fn("BuiltinPlugins.findBuiltinPlugin")(function* (
  builtinId: string,
) {
  const rootDir = yield* resolveBuiltinPluginsDir();
  if (Option.isNone(rootDir)) {
    return Option.none<BuiltinPluginEntry>();
  }
  const direct = yield* readBuiltinEntry(rootDir.value, builtinId);
  if (Option.isSome(direct)) {
    return direct;
  }
  const all = yield* listBuiltinPlugins();
  const byManifestId = all.find((entry) => entry.manifest.id === builtinId);
  return byManifestId === undefined ? Option.none<BuiltinPluginEntry>() : Option.some(byManifestId);
});
