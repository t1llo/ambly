import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type PluginInstallInput,
  PluginManifest,
  type PluginSource,
} from "@t3tools/contracts/plugins";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltinPlugins from "./BuiltinPlugins.ts";

const PLUGIN_MANIFEST_FILE_NAME = "ambly-plugin.json";
const REPO_PLUGINS_RELATIVE_DIR = ".ambly/plugins";

const GIT_TIMEOUT = "120 seconds";
const WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;

const decodeManifestJson = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginManifest));

export class PluginDiscoveryError extends Schema.TaggedError<PluginDiscoveryError>()(
  "PluginDiscoveryError",
  {
    operation: Schema.String,
    reason: Schema.String,
    pluginPath: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Plugin discovery failed during ${this.operation}: ${this.reason}`;
  }
}

export interface DiscoveredInstalledPlugin {
  readonly pluginDir: string;
  readonly realDir: string;
  readonly isSymlink: boolean;
  readonly manifest: PluginManifest;
}

export interface DiscoveredRepoPlugin {
  readonly projectId: ProjectId;
  readonly repoPath: string;
  readonly pluginDir: string;
  readonly manifest: PluginManifest;
}

export interface InstalledPluginArtifact {
  readonly manifest: PluginManifest;
  readonly installDir: string;
  readonly source: PluginSource;
}

export interface PluginSourceRecord {
  readonly id: PluginManifest["id"];
  readonly source: PluginSource;
  readonly installDir: string;
}

function isSubPathWithin(pathService: Path.Path, rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = pathService.resolve(rootDir);
  const resolvedTarget = pathService.resolve(candidatePath);
  const relative = pathService.relative(resolvedRoot, resolvedTarget);
  return (
    relative.length > 0 &&
    relative !== "." &&
    !relative.startsWith("..") &&
    !pathService.isAbsolute(relative)
  );
}

function resolveSafeRelativePath(
  pathService: Path.Path,
  rootDir: string,
  relativePath: string,
): string | null {
  const trimmed = relativePath.trim();
  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    pathService.isAbsolute(trimmed) ||
    WINDOWS_DRIVE_PATTERN.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed.replaceAll("\\", "/");
  const resolvedRoot = pathService.resolve(rootDir);
  const resolvedTarget = pathService.resolve(resolvedRoot, normalized);
  return isSubPathWithin(pathService, resolvedRoot, resolvedTarget) ? resolvedTarget : null;
}

const isSafeGitArg = (value: string): boolean => {
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith("-") && !trimmed.includes("\0");
};

export class PluginDiscovery extends Context.Service<
  PluginDiscovery,
  {
    readonly readManifest: (
      pluginDir: string,
    ) => Effect.Effect<PluginManifest, PluginDiscoveryError>;
    readonly computeClientRevision: (
      pluginDir: string,
      manifest: PluginManifest,
    ) => Effect.Effect<string | undefined, PluginDiscoveryError>;
    readonly resolveContainedFile: (
      pluginDir: string,
      relativePath: string,
    ) => Effect.Effect<string, PluginDiscoveryError>;
    readonly scanInstalledPlugins: Effect.Effect<ReadonlyArray<DiscoveredInstalledPlugin>>;
    readonly scanProjectPlugins: (
      projects: ReadonlyArray<{ readonly projectId: ProjectId; readonly workspaceRoot: string }>,
    ) => Effect.Effect<ReadonlyArray<DiscoveredRepoPlugin>>;
    readonly installPlugin: (
      input: PluginInstallInput,
    ) => Effect.Effect<InstalledPluginArtifact, PluginDiscoveryError>;
    readonly updateFromSource: (
      entry: PluginSourceRecord,
    ) => Effect.Effect<PluginManifest, PluginDiscoveryError>;
    readonly removeInstalledFiles: (
      entry: PluginSourceRecord,
    ) => Effect.Effect<void, PluginDiscoveryError>;
  }
>()("t3/plugins/PluginDiscovery") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const t3ProjectFileLoader = yield* T3ProjectFileLoader.T3ProjectFileLoader;

  const verifyEntryPath = Effect.fn("PluginDiscovery.verifyEntryPath")(function* (
    pluginDir: string,
    fieldName: string,
    relativePath: string,
  ) {
    const resolved = resolveSafeRelativePath(path, pluginDir, relativePath);
    if (resolved === null) {
      return yield* new PluginDiscoveryError({
        operation: "validateManifest",
        pluginPath: pluginDir,
        reason: `Entry path "${fieldName}" escapes plugin directory.`,
      });
    }
    // If the file already exists on disk, ensure symlinks also resolve inside the plugin root.
    const realRoot = yield* fs.realPath(pluginDir).pipe(Effect.orElseSucceed(() => null));
    const realTarget = yield* fs.realPath(resolved).pipe(Effect.orElseSucceed(() => null));
    if (realRoot !== null && realTarget !== null && !isSubPathWithin(path, realRoot, realTarget)) {
      return yield* new PluginDiscoveryError({
        operation: "validateManifest",
        pluginPath: pluginDir,
        reason: `Entry path "${fieldName}" resolves outside plugin directory.`,
      });
    }
    return resolved;
  });

  const resolveContainedFile: PluginDiscovery["Service"]["resolveContainedFile"] = Effect.fn(
    "PluginDiscovery.resolveContainedFile",
  )(function* (pluginDir, relativePath) {
    const resolved = resolveSafeRelativePath(path, pluginDir, relativePath);
    if (resolved === null) {
      return yield* new PluginDiscoveryError({
        operation: "resolveAsset",
        pluginPath: pluginDir,
        reason: "Requested path escapes plugin directory.",
      });
    }
    const realRoot = yield* fs.realPath(pluginDir).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "resolveAsset",
            pluginPath: pluginDir,
            reason: "Plugin directory is unavailable.",
            cause,
          }),
      ),
    );
    const realTarget = yield* fs.realPath(resolved).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "resolveAsset",
            pluginPath: resolved,
            reason: "Requested plugin file does not exist.",
            cause,
          }),
      ),
    );
    if (!isSubPathWithin(path, realRoot, realTarget)) {
      return yield* new PluginDiscoveryError({
        operation: "resolveAsset",
        pluginPath: pluginDir,
        reason: "Requested file resolves outside plugin directory.",
      });
    }
    const stat = yield* fs.stat(realTarget).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "resolveAsset",
            pluginPath: realTarget,
            reason: "Unable to stat plugin file.",
            cause,
          }),
      ),
    );
    if (stat.type !== "File") {
      return yield* new PluginDiscoveryError({
        operation: "resolveAsset",
        pluginPath: realTarget,
        reason: "Requested path is not a file.",
      });
    }
    return realTarget;
  });

  const readManifest: PluginDiscovery["Service"]["readManifest"] = Effect.fn(
    "PluginDiscovery.readManifest",
  )(function* (pluginDir) {
    const resolvedDir = path.resolve(pluginDir);
    const manifestPath = path.join(resolvedDir, PLUGIN_MANIFEST_FILE_NAME);
    const raw = yield* fs.readFileString(manifestPath).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "readManifest",
            pluginPath: manifestPath,
            reason: `Could not read ${PLUGIN_MANIFEST_FILE_NAME}.`,
            cause,
          }),
      ),
    );
    const manifest = yield* decodeManifestJson(raw).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "decodeManifest",
            pluginPath: manifestPath,
            reason: `Invalid ${PLUGIN_MANIFEST_FILE_NAME} schema.`,
            cause,
          }),
      ),
    );

    if (manifest.server !== undefined) {
      yield* verifyEntryPath(resolvedDir, "server.entry", manifest.server.entry);
    }
    if (manifest.client !== undefined) {
      yield* verifyEntryPath(resolvedDir, "client.entry", manifest.client.entry);
      for (const [index, stylePath] of (manifest.client.styles ?? []).entries()) {
        yield* verifyEntryPath(resolvedDir, `client.styles[${index}]`, stylePath);
      }
    }
    return manifest;
  });

  const computeClientRevision: PluginDiscovery["Service"]["computeClientRevision"] = Effect.fn(
    "PluginDiscovery.computeClientRevision",
  )(function* (pluginDir, manifest) {
    if (manifest.client === undefined) {
      return undefined;
    }
    const resolvedDir = path.resolve(pluginDir);
    const relPaths = [manifest.client.entry, ...(manifest.client.styles ?? [])];
    const encoder = new TextEncoder();
    const parts: Array<Uint8Array> = [];
    for (const relPath of relPaths) {
      const target = yield* verifyEntryPath(resolvedDir, "client", relPath);
      const bytes = yield* fs.readFile(target).pipe(Effect.orElseSucceed(() => null));
      if (bytes === null) {
        parts.push(encoder.encode(`missing:${relPath}\n`));
      } else {
        parts.push(encoder.encode(`file:${relPath}:${bytes.byteLength}\n`));
        parts.push(bytes);
        parts.push(encoder.encode("\n"));
      }
    }
    const totalBytes = parts.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of parts) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const hex = yield* digest.digestHex(Digest.sha256, combined).pipe(Effect.orDie);
    return hex.slice(0, 16);
  });

  const runGit = Effect.fn("PluginDiscovery.runGit")(function* (
    args: ReadonlyArray<string>,
    cwd?: string,
  ) {
    const output = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", args, {
            ...(cwd === undefined ? {} : { cwd }),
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
        return { stdout, stderr, exitCode };
      }),
    ).pipe(
      Effect.timeoutOption(GIT_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "git",
            reason: "Failed to execute git command.",
            cause,
          }),
      ),
    );
    if (Option.isNone(output)) {
      return yield* new PluginDiscoveryError({
        operation: "git",
        reason: "Git command timed out.",
      });
    }
    if (output.value.exitCode !== 0) {
      const detail = output.value.stderr.trim() || output.value.stdout.trim();
      return yield* new PluginDiscoveryError({
        operation: "git",
        reason: detail.length > 0 ? detail.slice(0, 400) : "Git exited with non-zero status.",
      });
    }
    return output.value;
  });

  // Removes an existing plugin target strictly inside pluginsDir without following symlinks.
  const removeTargetInsidePluginsDir = Effect.fn("PluginDiscovery.removeTargetInsidePluginsDir")(
    function* (targetDir: string) {
      if (!isSubPathWithin(path, config.pluginsDir, targetDir)) {
        return yield* new PluginDiscoveryError({
          operation: "remove",
          pluginPath: targetDir,
          reason: "Refusing to modify path outside plugins directory.",
        });
      }
      const stat = yield* fs.lstat(targetDir).pipe(
        Effect.asSome,
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeedNone,
        ),
        Effect.mapError(
          (cause) =>
            new PluginDiscoveryError({
              operation: "remove",
              pluginPath: targetDir,
              reason: "Could not inspect existing plugin target.",
              cause,
            }),
        ),
      );
      if (Option.isNone(stat)) {
        return;
      }
      yield* fs.remove(targetDir, { recursive: stat.value.type !== "SymbolicLink" }).pipe(
        Effect.mapError(
          (cause) =>
            new PluginDiscoveryError({
              operation: "remove",
              pluginPath: targetDir,
              reason: "Could not remove existing plugin directory.",
              cause,
            }),
        ),
      );
    },
  );

  const stageCopyIntoTarget = Effect.fn("PluginDiscovery.stageCopyIntoTarget")(function* (
    sourceDir: string,
    targetDir: string,
  ) {
    if (!isSubPathWithin(path, config.pluginsDir, targetDir)) {
      return yield* new PluginDiscoveryError({
        operation: "install",
        pluginPath: targetDir,
        reason: "Target install path escapes plugins directory.",
      });
    }
    const resolvedSource = path.resolve(sourceDir);
    const resolvedTarget = path.resolve(targetDir);
    if (resolvedSource === resolvedTarget) {
      return;
    }
    yield* fs.makeDirectory(config.pluginsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "install",
            pluginPath: config.pluginsDir,
            reason: "Could not create plugins directory.",
            cause,
          }),
      ),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const stagingParent = yield* Effect.acquireRelease(
          fs
            .makeTempDirectory({
              directory: config.pluginsDir,
              prefix: ".tmp-install-",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new PluginDiscoveryError({
                    operation: "install",
                    pluginPath: config.pluginsDir,
                    reason: "Could not create staging directory.",
                    cause,
                  }),
              ),
            ),
          (dir) => fs.remove(dir, { recursive: true }).pipe(Effect.ignore({ log: true })),
        );
        const stagedPayload = path.join(stagingParent, "payload");
        yield* fs.copy(resolvedSource, stagedPayload).pipe(
          Effect.mapError(
            (cause) =>
              new PluginDiscoveryError({
                operation: "install",
                pluginPath: resolvedSource,
                reason: "Could not copy plugin files.",
                cause,
              }),
          ),
        );
        yield* removeTargetInsidePluginsDir(resolvedTarget);
        yield* fs.rename(stagedPayload, resolvedTarget).pipe(
          Effect.mapError(
            (cause) =>
              new PluginDiscoveryError({
                operation: "install",
                pluginPath: resolvedTarget,
                reason: "Could not move staged plugin into place.",
                cause,
              }),
          ),
        );
      }),
    );
  });

  const cloneGitPlugin = Effect.fn("PluginDiscovery.cloneGitPlugin")(function* (input: {
    readonly url: string;
    readonly ref?: string | undefined;
    readonly subdir?: string | undefined;
    readonly expectedId?: PluginManifest["id"] | undefined;
  }) {
    if (!isSafeGitArg(input.url)) {
      return yield* new PluginDiscoveryError({
        operation: "gitInstall",
        reason: "Invalid git repository URL.",
      });
    }
    if (input.ref !== undefined && !isSafeGitArg(input.ref)) {
      return yield* new PluginDiscoveryError({
        operation: "gitInstall",
        reason: "Invalid git ref.",
      });
    }
    yield* fs.makeDirectory(config.pluginsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginDiscoveryError({
            operation: "gitInstall",
            pluginPath: config.pluginsDir,
            reason: "Could not create plugins directory.",
            cause,
          }),
      ),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const tmpDir = yield* Effect.acquireRelease(
          fs
            .makeTempDirectory({
              directory: config.pluginsDir,
              prefix: ".tmp-git-",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new PluginDiscoveryError({
                    operation: "gitInstall",
                    pluginPath: config.pluginsDir,
                    reason: "Could not create temporary clone directory.",
                    cause,
                  }),
              ),
            ),
          (dir) => fs.remove(dir, { recursive: true }).pipe(Effect.ignore({ log: true })),
        );
        const cloneDir = path.join(tmpDir, "repo");
        const cloneArgs = [
          "clone",
          "--depth",
          "1",
          ...(input.ref !== undefined ? ["--branch", input.ref] : []),
          "--",
          input.url,
          cloneDir,
        ];
        yield* runGit(cloneArgs);

        const pluginSourceDir =
          input.subdir !== undefined && input.subdir.trim().length > 0
            ? resolveSafeRelativePath(path, cloneDir, input.subdir)
            : cloneDir;
        if (pluginSourceDir === null) {
          return yield* new PluginDiscoveryError({
            operation: "gitInstall",
            reason: "Configured subdir escapes cloned repository.",
          });
        }
        const manifest = yield* readManifest(pluginSourceDir);
        if (input.expectedId !== undefined && manifest.id !== input.expectedId) {
          return yield* new PluginDiscoveryError({
            operation: "gitUpdate",
            reason: `Updated manifest id "${manifest.id}" does not match "${input.expectedId}".`,
          });
        }
        const targetDir = path.join(config.pluginsDir, manifest.id);
        yield* removeTargetInsidePluginsDir(targetDir);
        yield* fs.rename(pluginSourceDir, targetDir).pipe(
          Effect.mapError(
            (cause) =>
              new PluginDiscoveryError({
                operation: "gitInstall",
                pluginPath: targetDir,
                reason: "Could not move cloned plugin into place.",
                cause,
              }),
          ),
        );
        return { manifest, installDir: targetDir };
      }),
    );
  });

  const scanInstalledPlugins: PluginDiscovery["Service"]["scanInstalledPlugins"] = Effect.gen(
    function* () {
      const entries = yield* fs
        .readDirectory(config.pluginsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      const sortedEntries = [...entries].toSorted((left, right) => left.localeCompare(right));
      const discovered: Array<DiscoveredInstalledPlugin> = [];
      for (const name of sortedEntries) {
        if (name.startsWith(".")) continue;
        const pluginDir = path.join(config.pluginsDir, name);
        const lstat = yield* fs.lstat(pluginDir).pipe(Effect.orElseSucceed(() => null));
        if (lstat === null) continue;
        const isSymlink = lstat.type === "SymbolicLink";
        const stat = isSymlink
          ? yield* fs.stat(pluginDir).pipe(Effect.orElseSucceed(() => null))
          : lstat;
        if (stat?.type !== "Directory") continue;
        const realDir = yield* fs.realPath(pluginDir).pipe(Effect.orElseSucceed(() => pluginDir));
        const manifest = yield* readManifest(pluginDir).pipe(
          Effect.asSome,
          Effect.catch((error) =>
            Effect.logWarning("Skipping invalid installed plugin.", {
              pluginDir,
              reason: error.reason,
            }).pipe(Effect.as(Option.none<PluginManifest>())),
          ),
        );
        if (Option.isSome(manifest)) {
          discovered.push({
            pluginDir,
            realDir,
            isSymlink,
            manifest: manifest.value,
          });
        }
      }
      return discovered as ReadonlyArray<DiscoveredInstalledPlugin>;
    },
  ).pipe(Effect.withSpan("PluginDiscovery.scanInstalledPlugins"));

  const scanProjectPlugins: PluginDiscovery["Service"]["scanProjectPlugins"] = Effect.fn(
    "PluginDiscovery.scanProjectPlugins",
  )(function* (projects) {
    const discovered: Array<DiscoveredRepoPlugin> = [];
    const seen = new Set<string>();

    for (const project of projects) {
      const workspaceRoot = path.resolve(project.workspaceRoot);
      const repoPluginsRoot = path.join(workspaceRoot, REPO_PLUGINS_RELATIVE_DIR);
      const dirEntries = yield* fs
        .readDirectory(repoPluginsRoot)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));

      for (const name of [...dirEntries].toSorted((left, right) => left.localeCompare(right))) {
        if (name.startsWith(".")) continue;
        const pluginDir = path.join(repoPluginsRoot, name);
        const stat = yield* fs.stat(pluginDir).pipe(Effect.orElseSucceed(() => null));
        if (stat?.type !== "Directory") continue;
        const manifest = yield* readManifest(pluginDir).pipe(
          Effect.asSome,
          Effect.catch((error) =>
            Effect.logWarning("Skipping invalid repo plugin.", {
              projectId: project.projectId,
              pluginDir,
              reason: error.reason,
            }).pipe(Effect.as(Option.none<PluginManifest>())),
          ),
        );
        if (Option.isNone(manifest)) continue;
        const key = `${project.projectId}:${manifest.value.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        discovered.push({
          projectId: project.projectId,
          repoPath: path.relative(workspaceRoot, pluginDir).replaceAll("\\", "/"),
          pluginDir,
          manifest: manifest.value,
        });
      }

      const projectFile = yield* t3ProjectFileLoader.load(workspaceRoot).pipe(
        Effect.catchTags({
          T3ProjectFileLoadError: (error) =>
            Effect.logWarning("Skipping t3.json plugins after project file load error.", {
              projectId: project.projectId,
              workspaceRoot,
              filePath: error.filePath,
              operation: error.operation,
              reason: error.message,
            }).pipe(Effect.as(Option.none())),
        }),
      );
      if (Option.isNone(projectFile)) continue;
      for (const declaration of projectFile.value.plugins ?? []) {
        if (declaration.path === undefined) continue;
        const resolvedPluginDir = resolveSafeRelativePath(path, workspaceRoot, declaration.path);
        if (resolvedPluginDir === null) {
          yield* Effect.logWarning("Skipping t3.json plugin path outside workspace root.", {
            projectId: project.projectId,
            declaredPath: declaration.path,
          });
          continue;
        }
        const manifest = yield* readManifest(resolvedPluginDir).pipe(
          Effect.asSome,
          Effect.catch((error) =>
            Effect.logWarning("Skipping invalid t3.json plugin.", {
              projectId: project.projectId,
              pluginDir: resolvedPluginDir,
              reason: error.reason,
            }).pipe(Effect.as(Option.none<PluginManifest>())),
          ),
        );
        if (Option.isNone(manifest)) continue;
        if (declaration.id !== undefined && declaration.id !== manifest.value.id) {
          yield* Effect.logWarning("Skipping t3.json plugin whose id mismatches manifest.", {
            projectId: project.projectId,
            declaredId: declaration.id,
            manifestId: manifest.value.id,
          });
          continue;
        }
        const key = `${project.projectId}:${manifest.value.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        discovered.push({
          projectId: project.projectId,
          repoPath: path.relative(workspaceRoot, resolvedPluginDir).replaceAll("\\", "/"),
          pluginDir: resolvedPluginDir,
          manifest: manifest.value,
        });
      }
    }

    return discovered as ReadonlyArray<DiscoveredRepoPlugin>;
  });

  const installPlugin: PluginDiscovery["Service"]["installPlugin"] = Effect.fn(
    "PluginDiscovery.installPlugin",
  )(function* (input) {
    switch (input.kind) {
      case "local-copy": {
        const sourcePath = path.resolve(input.sourcePath);
        const manifest = yield* readManifest(sourcePath);
        const installDir = path.join(config.pluginsDir, manifest.id);
        yield* stageCopyIntoTarget(sourcePath, installDir);
        return {
          manifest,
          installDir,
          source: { kind: "local-copy", sourcePath },
        } satisfies InstalledPluginArtifact;
      }
      case "local-link": {
        const sourcePath = path.resolve(input.sourcePath);
        const manifest = yield* readManifest(sourcePath);
        const installDir = path.join(config.pluginsDir, manifest.id);
        if (!isSubPathWithin(path, config.pluginsDir, installDir)) {
          return yield* new PluginDiscoveryError({
            operation: "install",
            pluginPath: installDir,
            reason: "Target link path escapes plugins directory.",
          });
        }
        yield* fs.makeDirectory(config.pluginsDir, { recursive: true }).pipe(
          Effect.mapError(
            (cause) =>
              new PluginDiscoveryError({
                operation: "install",
                pluginPath: config.pluginsDir,
                reason: "Could not create plugins directory.",
                cause,
              }),
          ),
        );
        yield* removeTargetInsidePluginsDir(installDir);
        yield* fs.symlink(sourcePath, installDir).pipe(
          Effect.mapError(
            (cause) =>
              new PluginDiscoveryError({
                operation: "install",
                pluginPath: installDir,
                reason: "Could not create plugin symlink.",
                cause,
              }),
          ),
        );
        return {
          manifest,
          installDir,
          source: { kind: "local-link", sourcePath },
        } satisfies InstalledPluginArtifact;
      }
      case "git": {
        const cloned = yield* cloneGitPlugin({
          url: input.url,
          ref: input.ref,
          subdir: input.subdir,
        });
        return {
          manifest: cloned.manifest,
          installDir: cloned.installDir,
          source: {
            kind: "git",
            url: input.url,
            ...(input.ref === undefined ? {} : { ref: input.ref }),
            ...(input.subdir === undefined ? {} : { subdir: input.subdir }),
          },
        } satisfies InstalledPluginArtifact;
      }
      case "builtin": {
        const builtin = yield* BuiltinPlugins.findBuiltinPlugin(input.builtinId).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (Option.isNone(builtin)) {
          return yield* new PluginDiscoveryError({
            operation: "install",
            reason: `Builtin plugin "${input.builtinId}" was not found.`,
          });
        }
        const manifest = yield* readManifest(builtin.value.dir);
        const installDir = path.join(config.pluginsDir, manifest.id);
        yield* stageCopyIntoTarget(builtin.value.dir, installDir);
        return {
          manifest,
          installDir,
          source: { kind: "builtin", builtinId: builtin.value.builtinId },
        } satisfies InstalledPluginArtifact;
      }
    }
  });

  const updateFromSource: PluginDiscovery["Service"]["updateFromSource"] = Effect.fn(
    "PluginDiscovery.updateFromSource",
  )(function* (entry) {
    switch (entry.source.kind) {
      case "git": {
        const hasGitDir = yield* fs
          .exists(path.join(entry.installDir, ".git"))
          .pipe(Effect.orElseSucceed(() => false));
        if (entry.source.subdir === undefined && hasGitDir) {
          yield* runGit(["pull", "--ff-only"], entry.installDir);
          return yield* readManifest(entry.installDir);
        }
        const cloned = yield* cloneGitPlugin({
          url: entry.source.url,
          ref: entry.source.ref,
          subdir: entry.source.subdir,
          expectedId: entry.id,
        });
        return cloned.manifest;
      }
      case "local-copy": {
        const sourcePath = path.resolve(entry.source.sourcePath);
        const manifest = yield* readManifest(sourcePath);
        yield* stageCopyIntoTarget(sourcePath, entry.installDir);
        return manifest;
      }
      case "builtin": {
        const builtin = yield* BuiltinPlugins.findBuiltinPlugin(entry.source.builtinId).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        if (Option.isNone(builtin)) {
          return yield* new PluginDiscoveryError({
            operation: "update",
            reason: `Builtin plugin "${entry.source.builtinId}" was not found.`,
          });
        }
        const manifest = yield* readManifest(builtin.value.dir);
        yield* stageCopyIntoTarget(builtin.value.dir, entry.installDir);
        return manifest;
      }
      case "local-link":
      case "repo-discovered":
        return yield* readManifest(entry.installDir);
    }
  });

  const removeInstalledFiles: PluginDiscovery["Service"]["removeInstalledFiles"] = Effect.fn(
    "PluginDiscovery.removeInstalledFiles",
  )(function* (entry) {
    if (entry.source.kind === "repo-discovered") {
      return;
    }
    yield* removeTargetInsidePluginsDir(entry.installDir);
  });

  return PluginDiscovery.of({
    readManifest,
    computeClientRevision,
    resolveContainedFile,
    scanInstalledPlugins,
    scanProjectPlugins,
    installPlugin,
    updateFromSource,
    removeInstalledFiles,
  });
});

export const layer = Layer.effect(PluginDiscovery, make);
