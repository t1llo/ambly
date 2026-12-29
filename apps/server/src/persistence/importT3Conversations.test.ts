// oxlint-disable effecttsgo/node-builtin-import -- Reads fixture bytes directly to verify the source database is byte-identical after import.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderThreadId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { attachmentRelativePath, createAttachmentId } from "../attachmentStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { importT3Conversations } from "./importT3Conversations.ts";
import * as Sqlite from "./Sqlite.ts";

function databaseLayer(databasePath: string) {
  const database = Sqlite.layerFromPath(databasePath);
  const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer, ProjectStore.layer).pipe(
    Layer.provideMerge(database),
  );
  return EventSink.layer.pipe(
    Layer.provideMerge(stores),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provide(NodeServices.layer),
  );
}

class ImportFailed extends Schema.TaggedError<ImportFailed>()("ImportFailed", {
  cause: Schema.Defect(),
}) {}

const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const later = DateTime.makeUnsafe("2026-01-01T00:01:00.000Z");
const sourceProjectId = ProjectId.make("source-project");
const sourceThreadId = ThreadId.make("source-thread");
const providerInstanceId = ProviderInstanceId.make("codex");
const userMessageId = MessageId.make("source-user-msg");
const assistantMessageId = MessageId.make("source-assistant-msg");

it.effect(
  "copies projects, threads, messages, and attachments with new ids while keeping the source DB byte-identical",
  () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "ambly-t3-import-test-"));
    const sourceDir = NodePath.join(directory, "source");
    const targetDir = NodePath.join(directory, "target");
    const sourceDbPath = NodePath.join(sourceDir, "statev2.sqlite");
    const targetDbPath = NodePath.join(targetDir, "statev2.sqlite");
    NodeFS.mkdirSync(NodePath.join(sourceDir, "attachments"), { recursive: true });

    const attachmentId = createAttachmentId(sourceThreadId, ".txt")!;
    const attachment = {
      type: "file" as const,
      id: attachmentId,
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 11,
    };
    const relativeAttachment = attachmentRelativePath(attachment)!;
    NodeFS.writeFileSync(
      NodePath.join(sourceDir, "attachments", relativeAttachment),
      "hello ambly",
    );

    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id: sourceThreadId,
      projectId: sourceProjectId,
      title: "Fixture conversation",
      providerInstanceId,
      modelSelection: { instanceId: providerInstanceId, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: "/Users/example/.t3/worktrees/demo",
      activeProviderThreadId: ProviderThreadId.make("provider-thread-1"),
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: sourceThreadId,
      },
      forkedFrom: null,
      createdAt: now,
      updatedAt: later,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    };

    const userMessage: OrchestrationV2ConversationMessage = {
      createdBy: "user",
      creationSource: "web",
      id: userMessageId,
      threadId: sourceThreadId,
      runId: null,
      nodeId: null,
      role: "user",
      text: "Summarize the attachment.",
      attachments: [attachment],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };

    const assistantMessage: OrchestrationV2ConversationMessage = {
      createdBy: "agent",
      creationSource: "server",
      id: assistantMessageId,
      threadId: sourceThreadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text: "It greets Ambly.",
      attachments: [],
      streaming: false,
      createdAt: later,
      updatedAt: later,
    };

    return Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        yield* sink.commitProjectCommand({
          commandId: CommandId.make("source-project-cmd"),
          projectId: sourceProjectId,
          commandType: "project.create",
          acceptedAt: now,
          event: {
            eventId: EventId.make("source-project-evt"),
            aggregateKind: "project",
            aggregateId: sourceProjectId,
            occurredAt: DateTime.formatIso(now),
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.created",
            payload: {
              projectId: sourceProjectId,
              title: "Demo project",
              workspaceRoot: "/example/demo",
              defaultModelSelection: null,
              scripts: [],
              createdAt: DateTime.formatIso(now),
              updatedAt: DateTime.formatIso(now),
            },
          },
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make("source-thread-evt"),
              type: "thread.created",
              threadId: sourceThreadId,
              providerInstanceId,
              occurredAt: now,
              payload: thread,
            },
            {
              id: EventId.make("source-msg-1-evt"),
              type: "message.updated",
              threadId: sourceThreadId,
              occurredAt: now,
              payload: userMessage,
            },
            {
              id: EventId.make("source-msg-2-evt"),
              type: "message.updated",
              threadId: sourceThreadId,
              occurredAt: later,
              payload: assistantMessage,
            },
            {
              id: EventId.make("source-item-1-evt"),
              type: "turn-item.updated",
              threadId: sourceThreadId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("source-item-1"),
                threadId: sourceThreadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "completed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "user_message",
                createdBy: "user",
                creationSource: "web",
                inputIntent: "turn_start",
                messageId: userMessageId,
                text: userMessage.text,
                attachments: [attachment],
              },
            },
          ],
        });
        yield* sql`INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count
        ) VALUES (
          'sched-1', 'Nightly check', 'check', 1, '{"kind":"cron","cron":"0 9 * * *"}',
          ${sourceProjectId}, ${sourceThreadId}, '{"kind":"project"}',
          '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
          'user', 'web', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'idle', 0
        )`;
      }).pipe(Effect.provide(databaseLayer(sourceDbPath)));

      const sourceBytesBefore = NodeFS.readFileSync(sourceDbPath);

      const summary = yield* Effect.tryPromise({
        try: () => importT3Conversations(sourceDir, targetDir),
        catch: (cause) => new ImportFailed({ cause }),
      });

      assert.deepStrictEqual(summary, {
        importedProjectCount: 1,
        importedThreadCount: 1,
        importedMessageCount: 2,
        copiedAttachmentCount: 1,
      });

      const sourceBytesAfter = NodeFS.readFileSync(sourceDbPath);
      assert.isTrue(sourceBytesBefore.equals(sourceBytesAfter));

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projects = yield* (yield* ProjectStore.ProjectStoreV2).list();
        assert.lengthOf(projects, 1);
        assert.notEqual(projects[0]!.projectId, sourceProjectId);
        assert.equal(projects[0]!.title, "Demo project");

        const rows = yield* sql<{ thread_id: string }>`
          SELECT thread_id FROM orchestration_v2_projection_threads
        `;
        assert.lengthOf(rows, 1);
        const importedThreadId = ThreadId.make(rows[0]!.thread_id);
        assert.notEqual(importedThreadId, sourceThreadId);

        const projection = yield* (yield* ProjectionStore.ProjectionStoreV2).getThreadProjection(
          importedThreadId,
        );
        assert.equal(projection.thread.historyOrigin, "v1_import");
        assert.isNull(projection.thread.activeProviderThreadId);
        assert.equal(projection.thread.projectId, projects[0]!.projectId);
        assert.equal(projection.thread.worktreePath, "/Users/example/.t3/worktrees/demo");
        assert.deepStrictEqual(
          projection.messages.map((message) => message.text),
          ["Summarize the attachment.", "It greets Ambly."],
        );
        assert.notEqual(projection.messages[0]!.id, userMessageId);
        assert.notEqual(projection.messages[1]!.id, assistantMessageId);

        const copiedAttachment = projection.messages[0]!.attachments[0]!;
        assert.notEqual(copiedAttachment.id, attachmentId);
        const copiedRelativePath = attachmentRelativePath(copiedAttachment)!;
        assert.equal(
          NodeFS.readFileSync(NodePath.join(targetDir, "attachments", copiedRelativePath), "utf8"),
          "hello ambly",
        );

        assert.isEmpty(projection.providerThreads);
        assert.isEmpty(projection.runs);
        const [taskCount] = yield* sql<{ count: number }>`
          SELECT count(*) AS count FROM scheduled_tasks
        `;
        assert.equal(taskCount!.count, 0);
      }).pipe(Effect.provide(databaseLayer(targetDbPath)));
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
      ),
      Effect.provide(Logger.layer([], { mergeWithExisting: false })),
    );
  },
);
