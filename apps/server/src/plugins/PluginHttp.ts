import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { PluginId } from "@t3tools/contracts/plugins";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  authenticateMediaRequest,
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import { matchesIfNoneMatch } from "../httpConditional.ts";
import { requestUrl } from "../requestUrl.ts";
import * as PluginPushGate from "./PluginPushGate.ts";
import * as PluginRuntime from "./PluginRuntime.ts";

const PLUGIN_API_PREFIX = "/api/plugins";
const PLUGIN_GIT_PUSH_GATE_PATH = "/api/plugins/git-push-gate";

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const ALLOWED_EXT_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const STRIPPED_REQUEST_HEADERS = new Set(["authorization", "cookie", "x-ambly-push-gate-token"]);
const STRIPPED_RESPONSE_HEADERS = new Set(["set-cookie", "transfer-encoding", "connection"]);

const PushGateRefSchema = Schema.Struct({
  localRef: Schema.String,
  localSha: Schema.String,
  remoteRef: Schema.String,
  remoteSha: Schema.String,
});

const GitPushGateRequestSchema = Schema.Struct({
  cwd: Schema.String,
  branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
  remote: Schema.optionalKey(Schema.NullOr(Schema.String)),
  refs: Schema.optionalKey(Schema.Array(PushGateRefSchema)),
});

const decodePluginId = Schema.decodeUnknownOption(PluginId);
const decodeProjectId = Schema.decodeUnknownOption(ProjectId);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeGitPushGateBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GitPushGateRequestSchema),
);

class RequestBodyTooLarge extends Schema.TaggedError<RequestBodyTooLarge>()(
  "RequestBodyTooLarge",
  {},
) {}

const authenticateRawRouteWithScope =
  // Request instrumentation owns the span; keep auth check in the enclosing request span.
  Effect.fnUntraced(function* (
    scope: typeof AuthOrchestrationReadScope | typeof AuthOrchestrationOperateScope,
  ) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (!session.scopes.includes(scope)) {
      return yield* failEnvironmentScopeRequired(scope);
    }
    return session;
  });

const readBoundedBodyText = Effect.fn("PluginHttp.readBoundedBodyText")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const declared = Number(request.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return yield* new RequestBodyTooLarge();
  }
  const chunks: Array<Uint8Array> = [];
  let totalSize = 0;
  yield* request.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.suspend(() => {
        totalSize += chunk.byteLength;
        if (totalSize > MAX_BODY_BYTES) {
          return Effect.fail(new RequestBodyTooLarge());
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

const decodeAssetSubPath = (encodedSubPath: string): string | null => {
  const segments = encodedSubPath.split("/");
  const decodedSegments: Array<string> = [];
  for (const segment of segments) {
    if (segment.length === 0) continue;
    try {
      decodedSegments.push(decodeURIComponent(segment));
    } catch {
      return null;
    }
  }
  return decodedSegments.length === 0 ? null : decodedSegments.join("/");
};

const handleGitPushGate = Effect.fn("PluginHttp.handleGitPushGate")(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return HttpServerResponse.empty({ status: 403 });
  }
  if (request.method !== "POST") {
    return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });
  }
  const pushGate = yield* PluginPushGate.PluginPushGate;
  const token = request.headers[PluginPushGate.AMBLY_PUSH_GATE_TOKEN_HEADER];
  if (!pushGate.verifyHookToken(token)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "unauthorized", message: "Invalid push gate token." },
      { status: 401, headers: { "cache-control": "no-store" } },
    );
  }

  const rawBody = yield* readBoundedBodyText(request).pipe(
    Effect.asSome,
    Effect.catchTags({
      RequestBodyTooLarge: () => Effect.succeedNone,
      HttpServerError: () => Effect.succeedNone,
    }),
  );
  if (Option.isNone(rawBody)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "payload_too_large", message: "Push gate payload is invalid or too large." },
      { status: 413, headers: { "cache-control": "no-store" } },
    );
  }
  const parsed = yield* decodeGitPushGateBody(rawBody.value).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none()),
  );
  if (Option.isNone(parsed)) {
    return HttpServerResponse.jsonUnsafe(
      { error: "invalid_request", message: "Invalid push gate request payload." },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }

  const outcome = yield* pushGate.evaluate({
    projectId: null,
    cwd: parsed.value.cwd,
    branch: parsed.value.branch ?? null,
    remote: parsed.value.remote ?? null,
    refs: parsed.value.refs ?? [],
    initiator: "git-hook",
    emitProgress: () => {},
  });

  return HttpServerResponse.jsonUnsafe(outcome, {
    status: 200,
    headers: { "cache-control": "no-store" },
  });
});

const handlePluginAsset = Effect.fn("PluginHttp.handlePluginAsset")(function* (
  pluginId: PluginId,
  rawSubPath: string,
  url: URL,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
  }
  if (url.searchParams.has("wsTicket")) {
    yield* authenticateMediaRequest(AuthOrchestrationReadScope);
  } else {
    yield* authenticateRawRouteWithScope(AuthOrchestrationReadScope);
  }

  const assetSubPath = decodeAssetSubPath(rawSubPath);
  if (assetSubPath === null) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }

  const runtime = yield* PluginRuntime.PluginRuntime;
  const resolved = yield* runtime.resolvePluginAsset(pluginId, assetSubPath).pipe(
    Effect.asSome,
    Effect.catchTags({
      PluginOperationError: () => Effect.succeedNone,
    }),
  );
  if (Option.isNone(resolved)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const etag = `W/"${resolved.value.revision}"`;
  const headers: Record<string, string> = {
    "cache-control": "private, no-cache",
    "x-content-type-options": "nosniff",
    etag,
  };
  if (matchesIfNoneMatch(request.headers["if-none-match"], etag)) {
    return HttpServerResponse.empty({
      status: 304,
      headers,
    });
  }

  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(resolved.value.filePath).pipe(
    Effect.asSome,
    Effect.orElseSucceed(() => Option.none<Uint8Array>()),
  );
  if (Option.isNone(bytes)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  if (request.method === "HEAD") {
    return HttpServerResponse.stream(Stream.empty, {
      status: 200,
      headers,
      contentLength: bytes.value.byteLength,
      contentType: resolved.value.contentType,
    });
  }

  return HttpServerResponse.uint8Array(bytes.value, {
    status: 200,
    headers,
    contentType: resolved.value.contentType,
  });
});

const handlePluginExt = Effect.fn("PluginHttp.handlePluginExt")(function* (
  pluginId: PluginId,
  subPath: string,
  url: URL,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!ALLOWED_EXT_METHODS.has(request.method)) {
    return HttpServerResponse.empty({
      status: 405,
      headers: { allow: "GET, POST, PUT, PATCH, DELETE" },
    });
  }
  yield* authenticateRawRouteWithScope(AuthOrchestrationOperateScope);

  let body: unknown = undefined;
  if (request.method !== "GET" && request.method !== "HEAD") {
    const rawBody = yield* readBoundedBodyText(request).pipe(
      Effect.asSome,
      Effect.catchTags({
        RequestBodyTooLarge: () => Effect.succeedNone,
        HttpServerError: () => Effect.succeedNone,
      }),
    );
    if (Option.isNone(rawBody)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "payload_too_large", message: "Request body is too large." },
        { status: 413 },
      );
    }
    const contentType = (request.headers["content-type"] ?? "").toLowerCase();
    if (contentType.includes("application/json") && rawBody.value.trim().length > 0) {
      const parsed = yield* decodeUnknownJson(rawBody.value).pipe(
        Effect.asSome,
        Effect.orElseSucceed(() => Option.none<unknown>()),
      );
      if (Option.isNone(parsed)) {
        return HttpServerResponse.jsonUnsafe(
          { error: "invalid_json", message: "Malformed JSON request body." },
          { status: 400 },
        );
      }
      body = parsed.value;
    } else if (rawBody.value.length > 0) {
      body = rawBody.value;
    }
  }

  const query: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    query[key] = value;
  }
  const safeHeaders: Record<string, string> = {};
  for (const [key, value] of Object.entries(request.headers)) {
    if (value !== undefined && !STRIPPED_REQUEST_HEADERS.has(key.toLowerCase())) {
      safeHeaders[key.toLowerCase()] = value;
    }
  }

  const rawProjectId = query.projectId ?? safeHeaders["x-ambly-project-id"];
  const projectId =
    rawProjectId !== undefined ? Option.getOrUndefined(decodeProjectId(rawProjectId)) : undefined;

  const runtime = yield* PluginRuntime.PluginRuntime;
  const dispatched = yield* runtime
    .dispatchPluginHttp(pluginId, request.method, subPath, {
      method: request.method,
      path: subPath,
      query,
      headers: safeHeaders,
      body,
      ...(projectId === undefined ? {} : { projectId }),
    })
    .pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      Effect.catchTags({
        PluginOperationError: (error) => Effect.succeed({ ok: false as const, error }),
      }),
    );

  if (!dispatched.ok) {
    return HttpServerResponse.jsonUnsafe(
      { error: "plugin_error", message: dispatched.error.message },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  if (dispatched.result === null) {
    return HttpServerResponse.jsonUnsafe(
      { error: "not_found", message: "Plugin route not found." },
      { status: 404, headers: { "cache-control": "no-store" } },
    );
  }

  const responseHeaders: Record<string, string> = {
    "cache-control": "no-store",
  };
  for (const [key, value] of Object.entries(dispatched.result.headers ?? {})) {
    if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
      responseHeaders[key.toLowerCase()] = value;
    }
  }
  const responseBody = dispatched.result.body;
  if (responseBody === undefined || responseBody === null) {
    return HttpServerResponse.empty({
      status: dispatched.result.status,
      headers: responseHeaders,
    });
  }
  if (typeof responseBody === "string") {
    return HttpServerResponse.text(responseBody, {
      status: dispatched.result.status,
      headers: responseHeaders,
    });
  }
  if (responseBody instanceof Uint8Array) {
    return HttpServerResponse.uint8Array(responseBody, {
      status: dispatched.result.status,
      headers: responseHeaders,
    });
  }
  return HttpServerResponse.jsonUnsafe(responseBody, {
    status: dispatched.result.status,
    headers: responseHeaders,
  });
});

const pluginHttpHandler = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) {
    return HttpServerResponse.text("Bad Request", { status: 400 });
  }
  const pathname = url.value.pathname;
  if (pathname === PLUGIN_GIT_PUSH_GATE_PATH) {
    return yield* handleGitPushGate();
  }
  if (!pathname.startsWith(`${PLUGIN_API_PREFIX}/`)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const remainder = pathname.slice(`${PLUGIN_API_PREFIX}/`.length);
  const firstSlash = remainder.indexOf("/");
  if (firstSlash <= 0) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const rawPluginId = remainder.slice(0, firstSlash);
  const pluginId = decodePluginId(rawPluginId);
  if (Option.isNone(pluginId)) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }

  const afterPlugin = remainder.slice(firstSlash + 1);
  if (afterPlugin.startsWith("assets/")) {
    return yield* handlePluginAsset(pluginId.value, afterPlugin.slice("assets/".length), url.value);
  }
  if (afterPlugin === "ext" || afterPlugin.startsWith("ext/")) {
    const extSubPath = afterPlugin === "ext" ? "/" : `/${afterPlugin.slice("ext/".length)}`;
    return yield* handlePluginExt(pluginId.value, extSubPath, url.value);
  }
  return HttpServerResponse.text("Not Found", { status: 404 });
}).pipe(
  Effect.catchTags({
    EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
    EnvironmentInternalError: HttpServerRespondable.toResponse,
    EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
  }),
);

export const layer = HttpRouter.add("*", `${PLUGIN_API_PREFIX}/*`, pluginHttpHandler);
