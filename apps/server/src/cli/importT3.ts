import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";

import { importT3Conversations } from "../persistence/importT3Conversations.ts";

export class ImportT3CommandError extends Schema.TaggedError<ImportT3CommandError>()(
  "ImportT3CommandError",
  {
    source: Schema.String,
    destination: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not import T3 Code conversations from ${this.source} into ${this.destination}.`;
  }
}

const encodeImportResult = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      importedProjectCount: Schema.Number,
      importedThreadCount: Schema.Number,
      importedMessageCount: Schema.Number,
      copiedAttachmentCount: Schema.Number,
    }),
  ),
);

export const importT3Command = Command.make("import-t3", {
  source: Argument.String("source").pipe(
    Argument.withDescription("Source T3 Code state directory (for example ~/.t3/userdata)."),
  ),
  destination: Argument.String("destination").pipe(
    Argument.withDescription("Destination Ambly state directory (for example ~/.ambly/userdata)."),
  ),
}).pipe(
  Command.withDescription(
    "Copy conversations and attachments from a T3 Code state directory into an empty Ambly state directory without modifying T3 Code.",
  ),
  Command.withHandler(
    Effect.fn("cli.importT3")(function* ({ source, destination }) {
      const result = yield* Effect.tryPromise({
        try: () => importT3Conversations(source, destination),
        catch: (cause) => new ImportT3CommandError({ source, destination, cause }),
      });
      yield* Console.log(encodeImportResult(result));
    }),
  ),
);
