import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PluginRuntime from "./PluginRuntime.ts";

const PLUGIN_MCP_PATH_PREFIX = "/mcp/plugins/";

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const DEFAULT_MCP_PROTOCOL_VERSION = "2025-03-26";
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;

const JsonRpcIdSchema = Schema.Union([Schema.String, Schema.Number, Schema.Null]);

const JsonRpcRequestSchema = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(JsonRpcIdSchema),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

const decodePluginId = Schema.decodeUnknownOption(PluginId);
const decodeJsonRpcRequest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(JsonRpcRequestSchema),
);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

class McpRequestTooLarge extends Schema.TaggedError<McpRequestTooLarge>()(
  "McpRequestTooLarge",
  {},
) {}

const readBoundedBodyText = Effect.fn("PluginMcpHttp.readBoundedBodyText")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const declared = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    return yield* new McpRequestTooLarge();
  }
  const chunks: Array<Uint8Array> = [];
  let totalSize = 0;
  yield* request.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        totalSize += chunk.byteLength;
        if (totalSize > MAX_REQUEST_BYTES) {
          return Effect.fail(new McpRequestTooLarge());
        }
        chunks.push(chunk);
        return Effect.void;
      }),
    ),
  );
  const combined = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
});

const jsonRpcSuccess = (id: string | number | null, result: unknown) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id, result },
    { status: 200, headers: NO_STORE_HEADERS },
  );

const jsonRpcError = (id: string | number | null, code: number, message: string) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: "2.0", id, error: { code, message } },
    { status: 200, headers: NO_STORE_HEADERS },
  );

const isMcpContentResult = (
  value: unknown,
): value is { readonly content: ReadonlyArray<unknown>; readonly isError?: boolean } =>
  typeof value === "object" &&
  value !== null &&
  "content" in value &&
  Array.isArray((value as { readonly content: unknown }).content);

const makePluginMcpHandler = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const config = yield* ServerConfig.ServerConfig;
  const projectStoreOpt = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
  const runtime = yield* PluginRuntime.PluginRuntime;

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Reject browser Origins before evaluating credentials, matching MCP HTTP transport policy.
    if (request.headers.origin !== undefined) {
      return HttpServerResponse.empty({ status: 403 });
    }

    const url = requestUrl(request);
    if (Option.isNone(url)) {
      return HttpServerResponse.empty({ status: 400 });
    }

    const rawPluginId = url.value.pathname.slice(PLUGIN_MCP_PATH_PREFIX.length);
    if (rawPluginId.length === 0 || rawPluginId.includes("/")) {
      return HttpServerResponse.empty({ status: 404 });
    }
    const pluginId = decodePluginId(rawPluginId);
    if (Option.isNone(pluginId)) {
      return HttpServerResponse.empty({ status: 404 });
    }

    if (request.method === "GET") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });
    }
    if (request.method !== "POST" && request.method !== "DELETE") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });
    }

    const bearer = parseBearerToken(request) ?? "";
    const sessionScope = yield* registry.resolve(bearer);
    if (sessionScope === undefined) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        {
          status: 401,
          headers: {
            ...NO_STORE_HEADERS,
            "www-authenticate": 'Bearer error="invalid_token"',
          },
        },
      );
    }

    if (request.method === "DELETE") {
      return HttpServerResponse.empty({ status: 204, headers: NO_STORE_HEADERS });
    }

    const thread = yield* projections
      .findThread(sessionScope.thread.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null) {
      return HttpServerResponse.empty({ status: 404, headers: NO_STORE_HEADERS });
    }

    let projectWorkspaceRoot: string | undefined;
    if (Option.isSome(projectStoreOpt)) {
      const project = yield* projectStoreOpt.value
        .get(thread.projectId)
        .pipe(Effect.orElseSucceed(() => Option.none<ProjectStore.ProjectRow>()));
      if (Option.isSome(project)) {
        projectWorkspaceRoot = project.value.workspaceRoot;
      }
    }
    const cwd = thread.worktreePath ?? projectWorkspaceRoot ?? config.cwd;

    const rawBody = yield* readBoundedBodyText(request).pipe(
      Effect.asSome,
      Effect.catchTags({
        McpRequestTooLarge: () => Effect.succeedNone,
        HttpServerError: () => Effect.succeedNone,
      }),
    );
    if (Option.isNone(rawBody)) {
      return HttpServerResponse.empty({ status: 413, headers: NO_STORE_HEADERS });
    }

    const rpcMessage = yield* decodeJsonRpcRequest(rawBody.value).pipe(
      Effect.asSome,
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(rpcMessage)) {
      return jsonRpcError(null, -32700, "Parse error: invalid JSON-RPC 2.0 request.");
    }

    const { id, method, params } = rpcMessage.value;
    if (method === "notifications/initialized" || id === undefined) {
      return HttpServerResponse.empty({ status: 202, headers: NO_STORE_HEADERS });
    }

    switch (method) {
      case "initialize": {
        const snapshot = yield* runtime.list;
        const pluginRecord = snapshot.plugins.find((entry) => entry.id === pluginId.value);
        const requestedProtocol =
          typeof params?.protocolVersion === "string" && params.protocolVersion.trim().length > 0
            ? params.protocolVersion
            : DEFAULT_MCP_PROTOCOL_VERSION;
        return jsonRpcSuccess(id, {
          protocolVersion: requestedProtocol,
          capabilities: {
            tools: { listChanged: true },
          },
          serverInfo: {
            name: `ambly-plugin-${pluginId.value}`,
            version: pluginRecord?.manifest.version ?? "0.0.0",
          },
        });
      }
      case "ping":
        return jsonRpcSuccess(id, {});
      case "tools/list": {
        const tools = yield* runtime.listMcpToolsForPlugin(pluginId.value, thread.projectId);
        return jsonRpcSuccess(id, {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          })),
        });
      }
      case "tools/call": {
        const toolName = typeof params?.name === "string" ? params.name : "";
        if (toolName.length === 0) {
          return jsonRpcError(id, -32602, "Invalid params: tool name is required.");
        }
        const rawArgs = params?.arguments;
        const toolArgs: Record<string, unknown> =
          typeof rawArgs === "object" && rawArgs !== null && !Array.isArray(rawArgs)
            ? (rawArgs as Record<string, unknown>)
            : {};
        const callResult = yield* runtime
          .callMcpTool(pluginId.value, toolName, toolArgs, {
            projectId: thread.projectId,
            threadId: sessionScope.thread.threadId,
            cwd,
          })
          .pipe(
            Effect.map((value) => ({ ok: true as const, value })),
            Effect.catchTags({
              PluginOperationError: (error) => Effect.succeed({ ok: false as const, error }),
            }),
          );
        if (!callResult.ok) {
          return jsonRpcSuccess(id, {
            isError: true,
            content: [{ type: "text", text: callResult.error.message }],
          });
        }
        if (isMcpContentResult(callResult.value)) {
          return jsonRpcSuccess(id, callResult.value);
        }
        const textOutput =
          typeof callResult.value === "string"
            ? callResult.value
            : yield* encodeUnknownJson(
                callResult.value === undefined ? null : callResult.value,
              ).pipe(Effect.orElseSucceed(() => "null"));
        return jsonRpcSuccess(id, {
          content: [{ type: "text", text: textOutput }],
        });
      }
      default:
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  });
});

export const layer = Layer.unwrap(
  makePluginMcpHandler.pipe(
    Effect.map((handler) => HttpRouter.add("*", `${PLUGIN_MCP_PATH_PREFIX}*`, handler)),
  ),
);
