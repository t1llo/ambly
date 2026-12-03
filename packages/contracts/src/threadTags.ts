import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/** Tags match by exact spelling and case after trimming. */
export const ThreadTag = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value) =>
    /[\p{Cc}]/u.test(value) ? "A thread tag must be a single line of text." : true,
  ),
);
export type ThreadTag = typeof ThreadTag.Type;

/** Tags read back from storage or a peer. Lenient so a later tag rule never fails a whole thread. */
export const StoredThreadTags = Schema.Array(Schema.String).pipe(
  Schema.catchDecoding(() => Effect.succeedSome([])),
);

/** Reserved tag behind the sidebar's In review section. Sending a message or settling clears it. */
export const IN_REVIEW_THREAD_TAG = "in-review";

export function withoutInReviewTag<T extends { readonly tags?: ReadonlyArray<string> | undefined }>(
  thread: T,
): T {
  return thread.tags?.includes(IN_REVIEW_THREAD_TAG)
    ? { ...thread, tags: thread.tags.filter((tag) => tag !== IN_REVIEW_THREAD_TAG) }
    : thread;
}
