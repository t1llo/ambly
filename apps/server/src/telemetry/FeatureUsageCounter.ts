// Ambly fork: counts feature use in a local JSON file so the owner can see what goes unused.
// Only file writes happen here; there is no network client anywhere in this path.
import {
  AMBLY_USAGE_SETTINGS_SECTIONS,
  type AmblyUsageRecordInput,
  type AmblyUsageStatus,
  type AmblyUsageUpdateInput,
} from "@t3tools/contracts/amblyUsage";
import { STATIC_KEYBINDING_COMMANDS } from "@t3tools/contracts/keybindings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import { forkParked } from "../serverActivation.ts";

export interface UsageDimensions {
  readonly event: string;
  readonly feature?: string | undefined;
  readonly variant?: string | undefined;
  readonly surface?: string | undefined;
}

const Counter = Schema.Struct({
  event: Schema.String,
  feature: Schema.optionalKey(Schema.String),
  variant: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(Schema.String),
  count: Schema.Number,
  firstAt: Schema.String,
  lastAt: Schema.String,
  byDay: Schema.Record(Schema.String, Schema.Number),
});
interface MutableCounter {
  readonly event: string;
  readonly feature?: string;
  readonly variant?: string;
  readonly surface?: string;
  count: number;
  readonly firstAt: string;
  lastAt: string;
  readonly byDay: Record<string, number>;
}

const UsageFile = Schema.Struct({
  version: Schema.Literal(1),
  enabled: Schema.Boolean,
  counters: Schema.Record(Schema.String, Counter),
});
const UsageFileJson = fromJsonStringPretty(UsageFile);
const decodeUsageFile = Schema.decodeUnknownOption(UsageFileJson);
const encodeUsageFile = Schema.encodeEffect(UsageFileJson);

const CatalogFile = Schema.Struct({
  version: Schema.Literal(1),
  keybindingCommands: Schema.Array(Schema.String),
  settingsRoutes: Schema.Array(Schema.String),
  mcpTools: Schema.Array(Schema.String),
});
const encodeCatalogFile = Schema.encodeEffect(fromJsonStringPretty(CatalogFile));

const FLUSH_INTERVAL = "30 seconds";
const CATALOG_DELAY = "5 seconds";
const MAX_COUNTERS = 5_000;
const MAX_VALUE_LENGTH = 96;
const SAFE_VALUE = /^[A-Za-z0-9_.:-]+$/;

/** Anything outside the closed alphabet becomes "other", so free text can never be stored. */
const bounded = (value: string | undefined) =>
  value === undefined || value === ""
    ? undefined
    : value.length <= MAX_VALUE_LENGTH && SAFE_VALUE.test(value)
      ? value
      : "other";

const localZone = DateTime.zoneMakeLocal();
const localDay = (now: DateTime.Utc) => DateTime.formatIsoDate(DateTime.setZone(now, localZone));

export class FeatureUsageCounter extends Context.Service<
  FeatureUsageCounter,
  {
    readonly count: (dimensions: UsageDimensions, times?: number) => Effect.Effect<void>;
    /** Client UI events, credited to the connection's surface. Returns whether counting is on. */
    readonly recordClient: (
      input: AmblyUsageRecordInput,
      surface: string | undefined,
    ) => Effect.Effect<{ readonly enabled: boolean }>;
    /** Writes pending counts first so the file it names exists. */
    readonly status: Effect.Effect<AmblyUsageStatus>;
    readonly update: (input: AmblyUsageUpdateInput) => Effect.Effect<AmblyUsageStatus>;
    readonly flush: Effect.Effect<void>;
    /** MCP tool names for the catalog, read when it is written. */
    readonly setMcpToolNames: (names: () => ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("t3/telemetry/FeatureUsageCounter") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const usageDir = path.join(stateDir, "usage");
  const usagePath = path.join(usageDir, "feature-usage.json");
  const catalogPath = path.join(usageDir, "feature-catalog.json");
  const writeLock = yield* Semaphore.make(1);

  const saved = yield* fs.readFileString(usagePath).pipe(
    Effect.map(decodeUsageFile),
    Effect.catch(() => Effect.succeedNone),
  );
  let enabled = saved._tag === "Some" ? saved.value.enabled : true;
  const counters = new Map<string, MutableCounter>(
    saved._tag === "Some"
      ? Object.entries(saved.value.counters).map(([key, counter]) => [
          key,
          { ...counter, byDay: { ...counter.byDay } },
        ])
      : [],
  );
  let dirty = false;
  let mcpToolNames: () => ReadonlyArray<string> = () => [];
  let writtenCatalog: string | undefined;

  const write = (filePath: string, contents: string) =>
    writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const flush = writeLock
    .withPermits(1)(
      Effect.gen(function* () {
        if (!dirty) return;
        dirty = false;
        const contents = yield* encodeUsageFile({
          version: 1,
          enabled,
          counters: Object.fromEntries(counters),
        });
        yield* write(usagePath, `${contents}\n`).pipe(
          Effect.tapError(() => Effect.sync(() => (dirty = true))),
        );
      }),
    )
    .pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not write the feature usage file", { cause }),
      ),
    );

  const writeCatalog = writeLock
    .withPermits(1)(
      Effect.gen(function* () {
        const contents = yield* encodeCatalogFile({
          version: 1,
          keybindingCommands: [...STATIC_KEYBINDING_COMMANDS, "script.run"],
          settingsRoutes: [...AMBLY_USAGE_SETTINGS_SECTIONS],
          mcpTools: [...new Set(mcpToolNames())].toSorted(),
        });
        if (contents === writtenCatalog) return;
        yield* write(catalogPath, `${contents}\n`);
        writtenCatalog = contents;
      }),
    )
    .pipe(
      Effect.catch((cause) => Effect.logWarning("Could not write the feature catalog", { cause })),
    );

  const increment = (dimensions: UsageDimensions, times: number, now: DateTime.Utc) => {
    const event = bounded(dimensions.event) ?? "other";
    const feature = bounded(dimensions.feature);
    const variant = bounded(dimensions.variant);
    const surface = bounded(dimensions.surface);
    const key = `${event}|${feature ?? ""}|${variant ?? ""}|${surface ?? ""}`;
    const nowIso = DateTime.formatIso(now);
    const day = localDay(now);
    let counter = counters.get(key);
    if (counter === undefined) {
      if (counters.size >= MAX_COUNTERS) return;
      counter = {
        event,
        ...(feature === undefined ? {} : { feature }),
        ...(variant === undefined ? {} : { variant }),
        ...(surface === undefined ? {} : { surface }),
        count: 0,
        firstAt: nowIso,
        lastAt: nowIso,
        byDay: {},
      };
      counters.set(key, counter);
    }
    counter.count += times;
    counter.lastAt = nowIso;
    counter.byDay[day] = (counter.byDay[day] ?? 0) + times;
    dirty = true;
  };

  // Called for every analytics event, so it shares the caller's span instead of adding one.
  const count = Effect.fnUntraced(function* (dimensions: UsageDimensions, times = 1) {
    if (!enabled) return;
    const now = yield* DateTime.now;
    increment(dimensions, times, now);
  });

  const currentStatus = (): AmblyUsageStatus => ({ enabled, usagePath, catalogPath });

  yield* forkParked(
    Effect.sleep(CATALOG_DELAY).pipe(
      Effect.andThen(writeCatalog),
      Effect.andThen(flush.pipe(Effect.repeat(Schedule.spaced(FLUSH_INTERVAL)))),
    ),
  );
  yield* Effect.addFinalizer(() => flush);

  return FeatureUsageCounter.of({
    count,
    recordClient: Effect.fn("FeatureUsageCounter.recordClient")(function* (input, surface) {
      if (!enabled) return { enabled };
      const now = yield* DateTime.now;
      for (const { key, count: times } of input.events) {
        increment({ event: "ui", feature: key, surface }, times, now);
      }
      return { enabled };
    }),
    status: Effect.gen(function* () {
      if (!(yield* fs.exists(usagePath).pipe(Effect.orElseSucceed(() => false)))) dirty = true;
      yield* flush;
      yield* writeCatalog;
      return currentStatus();
    }).pipe(Effect.withSpan("FeatureUsageCounter.status")),
    update: Effect.fn("FeatureUsageCounter.update")(function* (input) {
      if (input.reset === true) counters.clear();
      if (input.enabled !== undefined) enabled = input.enabled;
      dirty = true;
      yield* flush;
      return currentStatus();
    }),
    flush,
    setMcpToolNames: Effect.fn("FeatureUsageCounter.setMcpToolNames")((names) =>
      Effect.sync(() => {
        mcpToolNames = names;
      }),
    ),
  });
});

export const layer = Layer.effect(FeatureUsageCounter, make);
