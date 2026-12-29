import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as AnalyticsService from "./AnalyticsService.ts";
import * as FeatureUsageCounter from "./FeatureUsageCounter.ts";

const layer = AnalyticsService.layer.pipe(
  Layer.provideMerge(FeatureUsageCounter.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "ambly-usage-test-" })),
  Layer.provideMerge(NodeServices.layer),
);

it.effect("counts events only in a local file and never queues one to send", () =>
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    const counter = yield* FeatureUsageCounter.FeatureUsageCounter;
    const fs = yield* FileSystem.FileSystem;

    yield* counter.setMcpToolNames(() => ["t3_thread_read", "preview_open", "t3_thread_read"]);

    assert.deepStrictEqual(yield* analytics.status, {
      effectiveTier: "off",
      configuredTier: "off",
    });
    assert.deepStrictEqual(yield* Stream.runCollect(analytics.statusChanges), []);
    assert.deepStrictEqual(yield* analytics.setTier({ tier: "full", raise: true }), {
      effectiveTier: "off",
      configuredTier: "off",
    });
    assert.deepStrictEqual(yield* analytics.status, {
      effectiveTier: "off",
      configuredTier: "off",
    });

    assert.isFalse(
      yield* analytics.record("feature.used", {
        feature: "thread.fork",
        surface: "web",
        threadId: "thread-secret",
      }),
    );
    assert.isFalse(
      yield* analytics.record("feature.used", { feature: "/Users/me/secret repo", surface: "web" }),
    );
    assert.isFalse(
      yield* analytics.recordError({
        runtime: "server",
        source: "provider.run",
        errorTag: "ProviderRunFailed",
      }),
    );
    yield* analytics.recordOwners([{ source: "connect", ownerId: "secret-owner" }], "server");
    yield* Effect.scoped(
      analytics.watchOwners([{ source: "connect", ownerId: "secret-owner" }], "client"),
    );
    yield* counter.recordClient({ events: [{ key: "ui:palette:chat.new", count: 2 }] }, "desktop");

    const { usagePath, catalogPath } = yield* counter.status;
    const contents = yield* fs.readFileString(usagePath);
    const { counters } = JSON.parse(contents);
    const forkCounter = counters["feature.used|thread.fork||web"];
    assert.strictEqual(forkCounter.count, 1);
    assert.strictEqual(typeof forkCounter.firstAt, "string");
    assert.strictEqual(forkCounter.lastAt, forkCounter.firstAt);
    assert.strictEqual(Object.values(forkCounter.byDay)[0], 1);
    assert.strictEqual(counters["feature.used|other||web"].count, 1);
    assert.strictEqual(counters["ui|ui:palette:chat.new||desktop"].count, 2);
    assert.notInclude(contents, "secret");
    assert.strictEqual((yield* fs.stat(usagePath)).mode & 0o777, 0o600);

    const catalog = JSON.parse(yield* fs.readFileString(catalogPath));
    assert.deepStrictEqual(catalog.mcpTools, ["preview_open", "t3_thread_read"]);
    assert.include(catalog.keybindingCommands, "chat.new");
    assert.include(catalog.keybindingCommands, "script.run");
    assert.include(catalog.settingsRoutes, "general");

    yield* counter.update({ enabled: false, reset: true });
    yield* analytics.record("feature.used", { feature: "thread.fork" });
    assert.deepStrictEqual(JSON.parse(yield* fs.readFileString(usagePath)).counters, {});
  }).pipe(Effect.provide(layer)),
);
