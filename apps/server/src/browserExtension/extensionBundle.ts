// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 content hashing has no Effect equivalent.
import * as NodeCrypto from "node:crypto";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { ServerConfig } from "../config.ts";

export interface ExtensionBundleInfo {
  readonly extensionPath: string | null;
  readonly bundledVersion: string | null;
  readonly bundledHash: string | null;
}

export class BrowserExtensionBundle extends Context.Service<
  BrowserExtensionBundle,
  {
    readonly info: Effect.Effect<ExtensionBundleInfo>;
    readonly sync: Effect.Effect<ExtensionBundleInfo>;
  }
>()("t3/browserExtension/extensionBundle/BrowserExtensionBundle") {}

interface BundleFile {
  readonly relPath: string;
  readonly bytes: Uint8Array;
}

const BundleSyncMetadata = Schema.Struct({
  version: Schema.Literal(1),
  bundledVersion: Schema.NullOr(Schema.String),
  bundledHash: Schema.NullOr(Schema.String),
  contentHash: Schema.String,
});
type BundleSyncMetadata = typeof BundleSyncMetadata.Type;

const BundleSyncMetadataJson = Schema.fromJsonString(BundleSyncMetadata);
const decodeSyncMetadata = Schema.decodeUnknownEffect(BundleSyncMetadataJson);
const encodeSyncMetadata = Schema.encodeEffect(BundleSyncMetadataJson);

const EMPTY_INFO: ExtensionBundleInfo = {
  extensionPath: null,
  bundledVersion: null,
  bundledHash: null,
};

class BundleSyncError extends Schema.TaggedError<BundleSyncError>()("BundleSyncError", {
  message: Schema.String,
}) {}

const MANIFEST_FILE = "manifest.json";
const BUNDLE_META_FILE = "bundle-meta.json";
const MONOREPO_PACKAGE_NAME = "@t3tools/monorepo";
const MAX_REPO_WALK_DEPTH = 10;
const MAX_BUNDLE_DEPTH = 8;
const MAX_BUNDLE_FILES = 200;
const MAX_BUNDLE_TOTAL_BYTES = 10 * 1024 * 1024;

const extensionDirOverride = Config.String("AMBLY_HELIUM_EXTENSION_DIR").pipe(Config.option);

const bytesEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const computeContentHash = (files: ReadonlyArray<BundleFile>): string => {
  const hash = NodeCrypto.createHash("sha256");
  for (const file of files) {
    hash.update(file.relPath);
    hash.update("\0");
    hash.update(file.bytes);
    hash.update("\0");
  }
  return hash.digest("hex");
};

const parseJsonObject = (raw: string): Record<string, unknown> | undefined => {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const extractBuildHash = (
  files: ReadonlyArray<BundleFile>,
  manifest: Record<string, unknown> | undefined,
  contentHash: string,
): string => {
  const manifestHash = manifest?.["bundleHash"];
  if (typeof manifestHash === "string" && manifestHash.length > 0) return manifestHash;

  const decoder = new TextDecoder();
  const metaFile = files.find((file) => file.relPath === BUNDLE_META_FILE);
  if (metaFile !== undefined) {
    const meta = parseJsonObject(decoder.decode(metaFile.bytes));
    const metaHash = meta?.["bundleHash"];
    if (typeof metaHash === "string" && metaHash.length > 0) return metaHash;
  }

  // Vite defines `__AMBLY_EXT_BUILD_HASH__` as a 16-hex literal inlined into background.js.
  const backgroundFile = files.find((file) => file.relPath === "background.js");
  if (backgroundFile !== undefined) {
    const source = decoder.decode(backgroundFile.bytes);
    const match =
      /\bbundleHash\s*:\s*["']([a-f0-9]{16})["']/.exec(source) ??
      /__AMBLY_EXT_BUILD_HASH__["']?\s*[:=]\s*["']([a-f0-9]{16})["']/.exec(source);
    if (match?.[1] !== undefined) return match[1];
  }

  return contentHash.slice(0, 16);
};

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const syncLock = yield* Semaphore.make(1);

  const rootDir = path.join(config.stateDir, "browser-extension");
  const targetDir = path.join(rootDir, "extension");
  const resolvedTargetDir = path.resolve(targetDir);
  const targetDirPrefix = resolvedTargetDir.endsWith(path.sep)
    ? resolvedTargetDir
    : `${resolvedTargetDir}${path.sep}`;
  const metadataPath = path.join(rootDir, "extension-bundle.json");
  let cachedInfo: ExtensionBundleInfo | undefined;

  const isWithinTargetDir = (candidatePath: string): boolean =>
    path.resolve(candidatePath).startsWith(targetDirPrefix);

  const isMonorepoRoot = Effect.fnUntraced(function* (dir: string) {
    const pkgPath = path.join(dir, "package.json");
    const pkgStat = yield* fs.lstat(pkgPath).pipe(Effect.orElseSucceed(() => null));
    if (pkgStat?.type !== "File") return false;
    const raw = yield* fs.readFileString(pkgPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return false;
    return parseJsonObject(raw)?.["name"] === MONOREPO_PACKAGE_NAME;
  });

  // Internal file-sync helpers below share the enclosing `BrowserExtensionBundle.sync` span.
  const isExtensionDir = Effect.fnUntraced(function* (dir: string) {
    const dirStat = yield* fs.lstat(dir).pipe(Effect.orElseSucceed(() => null));
    if (dirStat?.type !== "Directory") return false;
    const manifestStat = yield* fs
      .lstat(path.join(dir, MANIFEST_FILE))
      .pipe(Effect.orElseSucceed(() => null));
    return manifestStat?.type === "File";
  });

  const resolveSourceDir = Effect.fn("BrowserExtensionBundle.resolveSourceDir")(function* () {
    const override = yield* extensionDirOverride.pipe(
      Effect.orElseSucceed(() => Option.none<string>()),
    );
    const trimmedOverride = Option.getOrUndefined(override)?.trim();
    const candidates: Array<string> = [];
    const seen = new Set<string>();
    const addCandidate = (candidate: string) => {
      const resolved = path.resolve(candidate);
      if (seen.has(resolved)) return;
      seen.add(resolved);
      candidates.push(resolved);
    };

    if (trimmedOverride !== undefined && trimmedOverride.length > 0) {
      addCandidate(trimmedOverride);
    }
    addCandidate(path.join(import.meta.dirname, "helium-extension"));
    addCandidate(path.join(import.meta.dirname, "..", "helium-extension"));

    let cursor = import.meta.dirname;
    for (let depth = 0; depth < MAX_REPO_WALK_DEPTH; depth += 1) {
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      if (yield* isMonorepoRoot(cursor)) {
        addCandidate(path.join(cursor, "apps", "helium-extension", "dist"));
        break;
      }
      cursor = parent;
    }

    for (const candidate of candidates) {
      if (yield* isExtensionDir(candidate)) {
        return Option.some(candidate);
      }
    }
    return Option.none<string>();
  });

  const collectDir = Effect.fnUntraced(function* (
    dir: string,
    prefix: string,
    state: { readonly files: Array<BundleFile>; totalBytes: number },
    depth: number,
  ): Effect.fn.Return<void, PlatformError.PlatformError | BundleSyncError> {
    if (depth > MAX_BUNDLE_DEPTH) {
      return yield* new BundleSyncError({
        message: `Extension bundle exceeds maximum directory depth (${MAX_BUNDLE_DEPTH})`,
      });
    }
    const entries = yield* fs.readDirectory(dir);
    for (const entry of entries) {
      if (
        entry === ".DS_Store" ||
        entry === "." ||
        entry === ".." ||
        entry.includes("/") ||
        entry.includes("\\")
      ) {
        continue;
      }
      const fullPath = path.join(dir, entry);
      const stat = yield* fs.lstat(fullPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type === "SymbolicLink") continue;
      const relPath = prefix.length === 0 ? entry : `${prefix}/${entry}`;
      if (stat.type === "Directory") {
        yield* collectDir(fullPath, relPath, state, depth + 1);
      } else if (stat.type === "File") {
        if (state.files.length >= MAX_BUNDLE_FILES) {
          return yield* new BundleSyncError({
            message: `Extension bundle exceeds maximum file count (${MAX_BUNDLE_FILES})`,
          });
        }
        const statBytes = Number(stat.size);
        if (
          !Number.isFinite(statBytes) ||
          statBytes < 0 ||
          state.totalBytes + statBytes > MAX_BUNDLE_TOTAL_BYTES
        ) {
          return yield* new BundleSyncError({
            message: `Extension bundle exceeds maximum total size (${MAX_BUNDLE_TOTAL_BYTES} bytes)`,
          });
        }
        const bytes = yield* fs.readFile(fullPath);
        if (state.totalBytes + bytes.byteLength > MAX_BUNDLE_TOTAL_BYTES) {
          return yield* new BundleSyncError({
            message: `Extension bundle exceeds maximum total size (${MAX_BUNDLE_TOTAL_BYTES} bytes)`,
          });
        }
        state.totalBytes += bytes.byteLength;
        state.files.push({ relPath, bytes });
      }
    }
  });

  const collectFiles = Effect.fnUntraced(function* (sourceDir: string) {
    const state = { files: [] as Array<BundleFile>, totalBytes: 0 };
    yield* collectDir(sourceDir, "", state, 0);
    state.files.sort((a, b) => compareCodePoints(a.relPath, b.relPath));
    return state.files as ReadonlyArray<BundleFile>;
  });

  // Prunes removed files and empty subdirectories without following symlinks or removing `targetDir`.
  const pruneDir = Effect.fnUntraced(function* (
    dir: string,
    prefix: string,
    expectedPaths: ReadonlySet<string>,
  ): Effect.fn.Return<boolean> {
    const entries = yield* fs
      .readDirectory(dir)
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
    let remaining = 0;
    for (const entry of entries) {
      const fullPath = path.join(dir, entry);
      if (!isWithinTargetDir(fullPath)) continue;
      const stat = yield* fs.lstat(fullPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null) continue;
      if (stat.type === "SymbolicLink") {
        yield* fs.remove(fullPath, { force: true }).pipe(Effect.ignore);
        continue;
      }
      const relPath = prefix.length === 0 ? entry : `${prefix}/${entry}`;
      if (stat.type === "Directory") {
        const hasRemaining = yield* pruneDir(fullPath, relPath, expectedPaths);
        if (!hasRemaining) {
          yield* fs.remove(fullPath, { recursive: true, force: true }).pipe(Effect.ignore);
        } else {
          remaining += 1;
        }
      } else if (!expectedPaths.has(relPath)) {
        yield* fs.remove(fullPath, { force: true }).pipe(Effect.ignore);
      } else {
        remaining += 1;
      }
    }
    return remaining > 0;
  });

  const readSyncMetadata = Effect.fnUntraced(function* () {
    const metaStat = yield* fs.lstat(metadataPath).pipe(Effect.orElseSucceed(() => null));
    if (metaStat?.type !== "File") return undefined;
    const metadataRaw = yield* fs
      .readFileString(metadataPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (metadataRaw === null) return undefined;
    return yield* decodeSyncMetadata(metadataRaw).pipe(Effect.orElseSucceed(() => undefined));
  });

  const readExistingTargetInfo = Effect.fnUntraced(function* () {
    if (!(yield* isExtensionDir(targetDir))) return EMPTY_INFO;
    const metadata = yield* readSyncMetadata();
    if (metadata !== undefined) {
      return {
        extensionPath: targetDir,
        bundledVersion: metadata.bundledVersion,
        bundledHash: metadata.bundledHash,
      } satisfies ExtensionBundleInfo;
    }
    const manifestRaw = yield* fs
      .readFileString(path.join(targetDir, MANIFEST_FILE))
      .pipe(Effect.orElseSucceed(() => null));
    const manifest = manifestRaw === null ? undefined : parseJsonObject(manifestRaw);
    const bundledVersion = typeof manifest?.["version"] === "string" ? manifest["version"] : null;
    return {
      extensionPath: targetDir,
      bundledVersion,
      bundledHash: null,
    } satisfies ExtensionBundleInfo;
  });

  const targetMatchesFiles = Effect.fnUntraced(function* (files: ReadonlyArray<BundleFile>) {
    const checkedDirs = new Set<string>();
    for (const file of files) {
      const segments = file.relPath.split("/");
      let currentDir = targetDir;
      for (let i = 0; i < segments.length - 1; i += 1) {
        currentDir = path.join(currentDir, segments[i]!);
        if (checkedDirs.has(currentDir)) continue;
        const dirStat = yield* fs.lstat(currentDir).pipe(Effect.orElseSucceed(() => null));
        if (dirStat?.type !== "Directory") return false;
        checkedDirs.add(currentDir);
      }
      const destPath = path.join(targetDir, ...segments);
      if (!isWithinTargetDir(destPath)) return false;
      const stat = yield* fs.lstat(destPath).pipe(Effect.orElseSucceed(() => null));
      if (stat?.type !== "File" || Number(stat.size) !== file.bytes.byteLength) return false;
    }
    return true;
  });

  const syncOnce = Effect.fn("BrowserExtensionBundle.sync")(function* () {
    return yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const sourceDir = yield* resolveSourceDir();
        if (Option.isNone(sourceDir)) {
          const fallback = yield* readExistingTargetInfo();
          cachedInfo = fallback;
          return fallback;
        }

        const files = yield* collectFiles(sourceDir.value);
        const contentHash = computeContentHash(files);
        const manifestFile = files.find((file) => file.relPath === MANIFEST_FILE);
        const manifest =
          manifestFile === undefined
            ? undefined
            : parseJsonObject(new TextDecoder().decode(manifestFile.bytes));
        const bundledVersion =
          typeof manifest?.["version"] === "string" ? manifest["version"] : null;
        const bundledHash = extractBuildHash(files, manifest, contentHash);

        const rootStat = yield* fs.lstat(rootDir).pipe(Effect.orElseSucceed(() => null));
        if (rootStat?.type === "SymbolicLink") {
          yield* fs.remove(rootDir, { force: true });
        }
        yield* fs.makeDirectory(rootDir, { recursive: true, mode: 0o700 });
        yield* fs.chmod(rootDir, 0o700);

        const targetStat = yield* fs.lstat(targetDir).pipe(Effect.orElseSucceed(() => null));
        if (targetStat?.type === "SymbolicLink") {
          yield* fs.remove(targetDir, { force: true });
        }
        yield* fs.makeDirectory(targetDir, { recursive: true });

        const existingMetadata = yield* readSyncMetadata();
        const upToDate =
          existingMetadata?.contentHash === contentHash &&
          existingMetadata.bundledHash === bundledHash &&
          existingMetadata.bundledVersion === bundledVersion &&
          (yield* targetMatchesFiles(files));

        if (!upToDate) {
          const expectedPaths = new Set<string>();
          for (const file of files) {
            expectedPaths.add(file.relPath);
            const segments = file.relPath.split("/");
            const destPath = path.join(targetDir, ...segments);
            if (!isWithinTargetDir(destPath)) {
              return yield* new BundleSyncError({
                message: `Refusing to write extension file outside targetDir: ${file.relPath}`,
              });
            }
            let currentDir = targetDir;
            for (let i = 0; i < segments.length - 1; i += 1) {
              currentDir = path.join(currentDir, segments[i]!);
              const dirStat = yield* fs.lstat(currentDir).pipe(Effect.orElseSucceed(() => null));
              if (dirStat !== null && dirStat.type !== "Directory") {
                yield* fs.remove(currentDir, { force: true });
              }
            }
            yield* fs.makeDirectory(path.dirname(destPath), { recursive: true });
            const destStat = yield* fs.lstat(destPath).pipe(Effect.orElseSucceed(() => null));
            if (destStat !== null && destStat.type !== "File") {
              yield* fs.remove(destPath, {
                recursive: destStat.type === "Directory",
                force: true,
              });
            }
            const existingBytes =
              destStat?.type === "File"
                ? yield* fs.readFile(destPath).pipe(Effect.orElseSucceed(() => null))
                : null;
            if (existingBytes === null || !bytesEqual(existingBytes, file.bytes)) {
              yield* fs.writeFile(destPath, file.bytes);
            }
          }
          yield* pruneDir(targetDir, "", expectedPaths);
          const metaStat = yield* fs.lstat(metadataPath).pipe(Effect.orElseSucceed(() => null));
          if (metaStat?.type === "SymbolicLink") {
            yield* fs.remove(metadataPath, { force: true });
          }
          const nextMetadata: BundleSyncMetadata = {
            version: 1,
            bundledVersion,
            bundledHash,
            contentHash,
          };
          const metadataContents = yield* encodeSyncMetadata(nextMetadata);
          yield* writeFileStringAtomically({
            filePath: metadataPath,
            contents: metadataContents,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );
        }

        const nextInfo: ExtensionBundleInfo = {
          extensionPath: targetDir,
          bundledVersion,
          bundledHash,
        };
        cachedInfo = nextInfo;
        return nextInfo;
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to sync bundled Helium extension", { cause }).pipe(
            Effect.as(cachedInfo ?? EMPTY_INFO),
          ),
        ),
      ),
    );
  });

  const info = Effect.suspend(() =>
    cachedInfo !== undefined ? Effect.succeed(cachedInfo) : syncOnce(),
  );

  return BrowserExtensionBundle.of({
    info,
    sync: syncOnce(),
  });
});

export const layer = Layer.effect(BrowserExtensionBundle, make);
