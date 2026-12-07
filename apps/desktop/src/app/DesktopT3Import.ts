import { T3_CODE_HOME_DIR } from "@t3tools/shared/amblyBrand";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { msg } from "gt-i18n";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import { makeComponentLogger } from "./DesktopObservability.ts";

const IMPORT_CHOICE_MARKER = "t3-import-choice";

const { logWarning } = makeComponentLogger("desktop-t3-import");

class DesktopT3ImportError extends Schema.TaggedError<DesktopT3ImportError>()(
  "DesktopT3ImportError",
  {
    exitCode: Schema.Number,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail || `T3 Code import exited with code ${this.exitCode}.`;
  }
}

export interface OfferT3ImportInput {
  readonly homeDirectory: string;
  readonly destinationStateDir: string;
  readonly sourceStateDir?: string;
  readonly isPackaged: boolean;
  readonly compileCachePath: string;
  readonly backendEntryPath: string;
  readonly backendCwd: string;
}

const runImportCli = Effect.fn("desktop.t3Import.runCli")(function* (input: {
  readonly sourceStateDir: string;
  readonly destinationStateDir: string;
  readonly isPackaged: boolean;
  readonly compileCachePath: string;
  readonly backendEntryPath: string;
  readonly backendCwd: string;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const args = [
    ...(input.isPackaged ? ["--require", input.compileCachePath] : []),
    input.backendEntryPath,
    "import-t3",
    input.sourceStateDir,
    input.destinationStateDir,
  ];
  const handle = yield* spawner.spawn(
    ChildProcess.make(process.execPath, args, {
      cwd: input.backendCwd,
      env: { ELECTRON_RUN_AS_NODE: "1" },
      extendEnv: true,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
    }),
  );
  const [exitCode, stderr] = yield* Effect.all(
    [handle.exitCode, handle.stderr.pipe(Stream.decodeText(), Stream.mkString)],
    { concurrency: "unbounded" },
  );
  if (exitCode !== 0) {
    return yield* new DesktopT3ImportError({
      exitCode,
      detail: stderr.trim().slice(-2_000),
    });
  }
});

const writeChoiceMarker = Effect.fn("desktop.t3Import.writeChoiceMarker")(function* (
  destinationStateDir: string,
  choice: "imported" | "fresh",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(destinationStateDir, { recursive: true }).pipe(
    Effect.andThen(
      fs.writeFileString(path.join(destinationStateDir, IMPORT_CHOICE_MARKER), `${choice}\n`),
    ),
    Effect.catch((error) => logWarning("Could not record T3 Code import choice.", { error })),
  );
});

export const offerImport = Effect.fn("desktop.t3Import.offer")(function* (
  input: OfferT3ImportInput,
) {
  if (!input.homeDirectory || !input.destinationStateDir) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dialog = yield* ElectronDialog.ElectronDialog;
  const sourceStateDir =
    input.sourceStateDir ?? path.join(input.homeDirectory, T3_CODE_HOME_DIR, "userdata");
  const markerPath = path.join(input.destinationStateDir, IMPORT_CHOICE_MARKER);
  const destinationDb = path.join(input.destinationStateDir, "statev2.sqlite");
  const sourceDb = path.join(sourceStateDir, "statev2.sqlite");

  const exists = (target: string) => fs.exists(target).pipe(Effect.orElseSucceed(() => false));
  if ((yield* exists(markerPath)) || (yield* exists(destinationDb)) || !(yield* exists(sourceDb))) {
    return;
  }

  let failure: string | undefined;
  while (true) {
    const { response } = yield* dialog.showMessageBox({
      type: failure === undefined ? "question" : "error",
      title: m(msg("Import from T3 Code")),
      message:
        failure === undefined
          ? m(
              msg(
                "Copy your conversations and attachments from T3 Code? T3 Code's data is not changed.",
              ),
            )
          : m(msg("Could not copy conversations from T3 Code.")),
      ...(failure === undefined ? {} : { detail: failure }),
      buttons: [failure === undefined ? m(msg("Import")) : m(msg("Retry")), m(msg("Start fresh"))],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    });
    if (response !== 0) {
      yield* writeChoiceMarker(input.destinationStateDir, "fresh");
      return;
    }
    const result = yield* runImportCli({
      sourceStateDir,
      destinationStateDir: input.destinationStateDir,
      isPackaged: input.isPackaged,
      compileCachePath: input.compileCachePath,
      backendEntryPath: input.backendEntryPath,
      backendCwd: input.backendCwd,
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Success") {
      yield* writeChoiceMarker(input.destinationStateDir, "imported");
      return;
    }
    yield* logWarning("T3 Code conversation import failed.", { error: result.failure });
    failure =
      result.failure instanceof Error ? result.failure.message : "Could not run the importer.";
  }
});
