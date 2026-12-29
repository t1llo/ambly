import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { PluginId } from "@t3tools/contracts/plugins";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";

const AMBLY_PUSH_GATE_HOOK_MARKER = "# AMBLY-PUSH-GATE-HOOK";
export const AMBLY_PUSH_GATE_TOKEN_HEADER = "x-ambly-push-gate-token";
const GIT_HOOK_CMD_TIMEOUT = "15 seconds";
const PRE_PUSH_BACKUP_SUFFIX = ".ambly-prev";

export interface PushGateRefUpdate {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
}

export interface PushGateContext {
  readonly projectId: ProjectId | null;
  readonly cwd: string;
  readonly branch: string | null;
  readonly remote: string | null;
  readonly refs: ReadonlyArray<PushGateRefUpdate>;
  readonly initiator: "ui" | "mcp" | "git-hook" | "manual";
  readonly threadId?: ThreadId | undefined;
  readonly emitProgress: (message: string) => void;
}

export interface PushGateFinding {
  readonly severity: "critical" | "warning" | "info";
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly message: string;
  readonly suggestion?: string | undefined;
}

export interface PushGateResult {
  readonly decision: "allow" | "block" | "warn";
  readonly summary: string;
  readonly details?: string | undefined;
  readonly reviewThreadId?: string | undefined;
  readonly findings?: ReadonlyArray<PushGateFinding> | undefined;
}

export interface PushGateEvaluationEntry {
  readonly pluginId: PluginId;
  readonly gateId: string;
  readonly result: PushGateResult;
}

export interface PushGateEvaluationOutcome {
  readonly allowed: boolean;
  readonly blockingPluginId?: PluginId | undefined;
  readonly results: ReadonlyArray<PushGateEvaluationEntry>;
}

export type PushGateHandler = (
  context: PushGateContext,
) => PushGateResult | Promise<PushGateResult>;

export interface PrePushHookStatus {
  readonly installed: boolean;
  readonly hookPath: string | null;
  readonly hasPreviousHook: boolean;
}

export class PluginPushGateError extends Schema.TaggedError<PluginPushGateError>()(
  "PluginPushGateError",
  {
    operation: Schema.String,
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Plugin push gate failed during ${this.operation}: ${this.reason}`;
  }
}

interface RegisteredPushGate {
  readonly pluginId: PluginId;
  readonly gateId: string;
  readonly handler: PushGateHandler;
  readonly isActiveForProject: (projectId: ProjectId | null) => boolean;
}

const textEncoder = new TextEncoder();

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const shellSingleQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

const buildPrePushHookScript = (serverUrl: string, token: string): string => {
  const endpoint = `${serverUrl.replace(/\/+$/, "")}/api/plugins/git-push-gate`;
  return [
    "#!/usr/bin/env sh",
    AMBLY_PUSH_GATE_HOOK_MARKER,
    "set -eu",
    'REMOTE="${1:-}"',
    'URL="${2:-}"',
    'HOOK_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"',
    `PREV_HOOK="$HOOK_DIR/pre-push${PRE_PUSH_BACKUP_SUFFIX}"`,
    'REFS_PAYLOAD="$(cat || true)"',
    'if [ -x "$PREV_HOOK" ]; then',
    '  printf "%s\\n" "$REFS_PAYLOAD" | "$PREV_HOOK" "$REMOTE" "$URL" || exit $?',
    "fi",
    "if ! command -v node >/dev/null 2>&1; then",
    '  echo "[ambly-push-gate] node is not available on PATH; skipping push gate" >&2',
    "  exit 0",
    "fi",
    `AMBLY_GATE_ENDPOINT=${shellSingleQuote(endpoint)}`,
    `AMBLY_GATE_TOKEN=${shellSingleQuote(token)}`,
    'AMBLY_GATE_REMOTE="$REMOTE"',
    'AMBLY_GATE_CWD="$(pwd)"',
    'AMBLY_GATE_BRANCH="$(git symbolic-ref --short HEAD 2>/dev/null || true)"',
    "export AMBLY_GATE_ENDPOINT AMBLY_GATE_TOKEN AMBLY_GATE_REMOTE AMBLY_GATE_CWD AMBLY_GATE_BRANCH REFS_PAYLOAD",
    "node -e '",
    'const lines = (process.env.REFS_PAYLOAD || "").split(/\\r?\\n/).map((l) => l.trim()).filter(Boolean);',
    "const refs = lines.map((line) => {",
    '  const [localRef = "", localSha = "", remoteRef = "", remoteSha = ""] = line.split(/\\s+/);',
    "  return { localRef, localSha, remoteRef, remoteSha };",
    "});",
    "const payload = {",
    "  cwd: process.env.AMBLY_GATE_CWD || process.cwd(),",
    "  branch: process.env.AMBLY_GATE_BRANCH || null,",
    "  remote: process.env.AMBLY_GATE_REMOTE || null,",
    "  refs,",
    "};",
    "fetch(process.env.AMBLY_GATE_ENDPOINT, {",
    '  method: "POST",',
    "  headers: {",
    '    "content-type": "application/json",',
    `    "${AMBLY_PUSH_GATE_TOKEN_HEADER}": process.env.AMBLY_GATE_TOKEN || "",`,
    "  },",
    "  body: JSON.stringify(payload),",
    "}).then(async (res) => {",
    "  if (!res.ok) {",
    "    process.stderr.write(`[ambly-push-gate] server returned ${res.status}; allowing push\\n`);",
    "    process.exit(0);",
    "  }",
    "  const data = await res.json();",
    "  for (const entry of data.results || []) {",
    "    const r = entry.result || {};",
    "    if (r.summary) process.stderr.write(`[ambly-push-gate:${entry.pluginId}] ${r.decision}: ${r.summary}\\n`);",
    "    if (r.details) process.stderr.write(`${r.details}\\n`);",
    "    for (const f of r.findings || []) {",
    '      const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";',
    "      process.stderr.write(`  [${f.severity}]${loc} ${f.message}\\n`);",
    "    }",
    "  }",
    "  process.exit(data.allowed === false ? 1 : 0);",
    "}).catch((err) => {",
    '  process.stderr.write(`[ambly-push-gate] server unreachable (${err && err.message ? err.message : "unknown"}); allowing push\\n`);',
    "  process.exit(0);",
    "});",
    "'",
    "",
  ].join("\n");
};

const formatGateError = (error: unknown): string => {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return typeof error === "string" && error.trim().length > 0 ? error : "Push gate handler failed.";
};

export class PluginPushGate extends Context.Service<
  PluginPushGate,
  {
    readonly hookToken: string;
    readonly verifyHookToken: (token: string | undefined) => boolean;
    readonly registerGate: (
      pluginId: PluginId,
      gateId: string,
      handler: PushGateHandler,
      isActiveForProject: (projectId: ProjectId | null) => boolean,
    ) => () => void;
    readonly listGatesForPlugin: (pluginId: PluginId) => ReadonlyArray<string>;
    readonly evaluate: (context: PushGateContext) => Effect.Effect<PushGateEvaluationOutcome>;
    readonly installPrePushHook: (
      cwd: string,
      serverUrl: string,
      authToken?: string,
    ) => Effect.Effect<PrePushHookStatus, PluginPushGateError>;
    readonly uninstallPrePushHook: (
      cwd: string,
    ) => Effect.Effect<PrePushHookStatus, PluginPushGateError>;
    readonly getPrePushHookStatus: (cwd: string) => Effect.Effect<PrePushHookStatus>;
  }
>()("t3/plugins/PluginPushGate") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);

  const hookToken = yield* random.randomBytes(32).pipe(Effect.map(bytesToHex), Effect.orDie);
  const expectedTokenBytes = textEncoder.encode(hookToken);
  const gates = new Map<string, RegisteredPushGate>();

  const verifyHookToken: PluginPushGate["Service"]["verifyHookToken"] = (token) => {
    if (token === undefined || token.length === 0) return false;
    const candidateBytes = textEncoder.encode(token);
    return (
      candidateBytes.byteLength === expectedTokenBytes.byteLength &&
      Mac.timingSafeEqual(candidateBytes, expectedTokenBytes)
    );
  };

  const registerGate: PluginPushGate["Service"]["registerGate"] = (
    pluginId,
    gateId,
    handler,
    isActiveForProject,
  ) => {
    const key = `${pluginId}:${gateId}`;
    const entry: RegisteredPushGate = {
      pluginId,
      gateId,
      handler,
      isActiveForProject,
    };
    gates.set(key, entry);
    return () => {
      if (gates.get(key) === entry) {
        gates.delete(key);
      }
    };
  };

  const listGatesForPlugin: PluginPushGate["Service"]["listGatesForPlugin"] = (pluginId) => {
    const ids: Array<string> = [];
    for (const gate of gates.values()) {
      if (gate.pluginId === pluginId) {
        ids.push(gate.gateId);
      }
    }
    return ids.toSorted((left, right) => left.localeCompare(right));
  };

  const resolveProjectIdForCwd = Effect.fn("PluginPushGate.resolveProjectIdForCwd")(function* (
    cwd: string,
  ) {
    if (Option.isNone(projectStoreOpt)) {
      return null;
    }
    const projects = yield* projectStoreOpt.value
      .list()
      .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<ProjectStore.ProjectRow>));
    const normalizedCwd = normalizeProjectPathForComparison(path.resolve(cwd));
    let bestMatch: { readonly projectId: ProjectId; readonly length: number } | undefined;
    for (const project of projects) {
      const normalizedRoot = normalizeProjectPathForComparison(path.resolve(project.workspaceRoot));
      const matches =
        normalizedCwd === normalizedRoot ||
        normalizedCwd.startsWith(`${normalizedRoot}/`) ||
        normalizedCwd.startsWith(`${normalizedRoot}\\`);
      if (matches && (bestMatch === undefined || normalizedRoot.length > bestMatch.length)) {
        bestMatch = { projectId: project.projectId, length: normalizedRoot.length };
      }
    }
    return bestMatch?.projectId ?? null;
  });

  const evaluate: PluginPushGate["Service"]["evaluate"] = Effect.fn("PluginPushGate.evaluate")(
    function* (context) {
      const resolvedProjectId =
        context.projectId !== null ? context.projectId : yield* resolveProjectIdForCwd(context.cwd);
      const effectiveContext: PushGateContext = {
        ...context,
        projectId: resolvedProjectId,
      };
      const activeGates = Array.from(gates.values())
        .filter((gate) => gate.isActiveForProject(resolvedProjectId))
        .toSorted((left, right) =>
          left.pluginId === right.pluginId
            ? left.gateId.localeCompare(right.gateId)
            : left.pluginId.localeCompare(right.pluginId),
        );

      const results: Array<PushGateEvaluationEntry> = [];
      let blockingPluginId: PluginId | undefined;

      for (const gate of activeGates) {
        const result = yield* Effect.tryPromise({
          try: () => Promise.resolve(gate.handler(effectiveContext)),
          catch: (cause) =>
            new PluginPushGateError({
              operation: "evaluate",
              reason: formatGateError(cause),
              cause,
            }),
        }).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Plugin push gate threw an error.", {
              pluginId: gate.pluginId,
              gateId: gate.gateId,
              reason: error.reason,
            }).pipe(
              Effect.as<PushGateResult>({
                decision: "block",
                summary: `Push gate "${gate.gateId}" failed: ${error.reason}`,
              }),
            ),
          ),
        );
        results.push({
          pluginId: gate.pluginId,
          gateId: gate.gateId,
          result,
        });
        if (result.decision === "block" && blockingPluginId === undefined) {
          blockingPluginId = gate.pluginId;
        }
      }

      return {
        allowed: blockingPluginId === undefined,
        ...(blockingPluginId === undefined ? {} : { blockingPluginId }),
        results,
      } satisfies PushGateEvaluationOutcome;
    },
  );

  const resolveHooksDir = Effect.fn("PluginPushGate.resolveHooksDir")(function* (cwd: string) {
    const resolvedCwd = path.resolve(cwd);
    const output = yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make("git", ["rev-parse", "--git-path", "hooks"], {
            cwd: resolvedCwd,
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
      Effect.timeoutOption(GIT_HOOK_CMD_TIMEOUT),
      Effect.mapError(
        (cause) =>
          new PluginPushGateError({
            operation: "resolveHooksDir",
            reason: "Could not execute git rev-parse.",
            cause,
          }),
      ),
    );
    if (Option.isNone(output) || output.value.exitCode !== 0) {
      return yield* new PluginPushGateError({
        operation: "resolveHooksDir",
        reason: "Directory is not a Git repository.",
      });
    }
    const rawHooksDir = output.value.stdout.trim();
    if (rawHooksDir.length === 0) {
      return yield* new PluginPushGateError({
        operation: "resolveHooksDir",
        reason: "Git returned an empty hooks directory.",
      });
    }
    return path.isAbsolute(rawHooksDir) ? rawHooksDir : path.resolve(resolvedCwd, rawHooksDir);
  });

  const getPrePushHookStatus: PluginPushGate["Service"]["getPrePushHookStatus"] = Effect.fn(
    "PluginPushGate.getPrePushHookStatus",
  )(function* (cwd) {
    const hooksDir = yield* resolveHooksDir(cwd).pipe(Effect.orElseSucceed(() => null));
    if (hooksDir === null) {
      return {
        installed: false,
        hookPath: null,
        hasPreviousHook: false,
      } satisfies PrePushHookStatus;
    }
    const hookPath = path.join(hooksDir, "pre-push");
    const backupPath = `${hookPath}${PRE_PUSH_BACKUP_SUFFIX}`;
    const existing = yield* fs.readFileString(hookPath).pipe(Effect.orElseSucceed(() => null));
    const hasPreviousHook = yield* fs.exists(backupPath).pipe(Effect.orElseSucceed(() => false));
    return {
      installed: existing !== null && existing.includes(AMBLY_PUSH_GATE_HOOK_MARKER),
      hookPath,
      hasPreviousHook,
    } satisfies PrePushHookStatus;
  });

  const installPrePushHook: PluginPushGate["Service"]["installPrePushHook"] = Effect.fn(
    "PluginPushGate.installPrePushHook",
  )(function* (cwd, serverUrl, authToken) {
    const hooksDir = yield* resolveHooksDir(cwd);
    yield* fs.makeDirectory(hooksDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PluginPushGateError({
            operation: "installPrePushHook",
            reason: "Could not create git hooks directory.",
            cause,
          }),
      ),
    );
    const hookPath = path.join(hooksDir, "pre-push");
    const backupPath = `${hookPath}${PRE_PUSH_BACKUP_SUFFIX}`;
    const existing = yield* fs.readFileString(hookPath).pipe(Effect.orElseSucceed(() => null));
    const backupExists = yield* fs.exists(backupPath).pipe(Effect.orElseSucceed(() => false));
    if (existing !== null && !existing.includes(AMBLY_PUSH_GATE_HOOK_MARKER) && !backupExists) {
      yield* fs.rename(hookPath, backupPath).pipe(
        Effect.mapError(
          (cause) =>
            new PluginPushGateError({
              operation: "installPrePushHook",
              reason: "Could not back up existing pre-push hook.",
              cause,
            }),
        ),
      );
    }
    const script = buildPrePushHookScript(serverUrl, authToken ?? hookToken);
    yield* fs.writeFileString(hookPath, script).pipe(
      Effect.mapError(
        (cause) =>
          new PluginPushGateError({
            operation: "installPrePushHook",
            reason: "Could not write pre-push hook.",
            cause,
          }),
      ),
    );
    yield* fs.chmod(hookPath, 0o755).pipe(
      Effect.mapError(
        (cause) =>
          new PluginPushGateError({
            operation: "installPrePushHook",
            reason: "Could not mark pre-push hook executable.",
            cause,
          }),
      ),
    );
    return yield* getPrePushHookStatus(cwd);
  });

  const uninstallPrePushHook: PluginPushGate["Service"]["uninstallPrePushHook"] = Effect.fn(
    "PluginPushGate.uninstallPrePushHook",
  )(function* (cwd) {
    const hooksDir = yield* resolveHooksDir(cwd);
    const hookPath = path.join(hooksDir, "pre-push");
    const backupPath = `${hookPath}${PRE_PUSH_BACKUP_SUFFIX}`;
    const existing = yield* fs.readFileString(hookPath).pipe(Effect.orElseSucceed(() => null));
    if (existing !== null && existing.includes(AMBLY_PUSH_GATE_HOOK_MARKER)) {
      const backupExists = yield* fs.exists(backupPath).pipe(Effect.orElseSucceed(() => false));
      if (backupExists) {
        yield* fs.rename(backupPath, hookPath).pipe(
          Effect.mapError(
            (cause) =>
              new PluginPushGateError({
                operation: "uninstallPrePushHook",
                reason: "Could not restore previous pre-push hook.",
                cause,
              }),
          ),
        );
      } else {
        yield* fs.remove(hookPath).pipe(
          Effect.mapError(
            (cause) =>
              new PluginPushGateError({
                operation: "uninstallPrePushHook",
                reason: "Could not remove pre-push hook.",
                cause,
              }),
          ),
        );
      }
    }
    return yield* getPrePushHookStatus(cwd);
  });

  return PluginPushGate.of({
    hookToken,
    verifyHookToken,
    registerGate,
    listGatesForPlugin,
    evaluate,
    installPrePushHook,
    uninstallPrePushHook,
    getPrePushHookStatus,
  });
});

export const layer = Layer.effect(PluginPushGate, make);
