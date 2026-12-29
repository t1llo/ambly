// Local fork: analytics never leave the machine. Every client event, owner report, error report,
// and feedback report reaches this service, which only feeds the local feature usage counter.
import type {
  ServerSetTelemetryTierInput,
  ServerTelemetryStatus,
  TelemetryLockedError,
} from "@t3tools/contracts/server";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as FeatureUsageCounter from "./FeatureUsageCounter.ts";
import type { TelemetryOwner } from "./Identify.ts";

/**
 * An automatic error report: closed codes and app frames, never a message or a stack. Callers
 * take the frames from the stack with `extractAppStackFrames`.
 */
export interface AnalyticsErrorReport {
  readonly runtime: "server" | "web" | "desktop";
  readonly source: string;
  readonly errorTag: string;
  readonly appFrames?: ReadonlyArray<string> | undefined;
  readonly provider?: string | undefined;
  readonly rawModel?: string | undefined;
}

const DISABLED_STATUS: ServerTelemetryStatus = {
  effectiveTier: "off",
  configuredTier: "off",
};

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** This host's tier and any lock or pause. Always `"off"` in this fork. */
    readonly status: Effect.Effect<ServerTelemetryStatus>;
    /** Emits the status now and after each change, for clients that show it. */
    readonly statusChanges: Stream.Stream<ServerTelemetryStatus>;

    /** Whether the event was queued to send; always false in this fork. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
    ) => Effect.Effect<boolean>;

    /** Disabled in this fork; never queues or sends automatic error reports. */
    readonly recordError: (report: AnalyticsErrorReport) => Effect.Effect<boolean>;

    /** Disabled in this fork; always remains `"off"` without sending telemetry. */
    readonly setTier: (
      input: ServerSetTelemetryTierInput,
    ) => Effect.Effect<ServerTelemetryStatus, TelemetryLockedError | ServerSettingsError>;

    readonly flush: Effect.Effect<void>;

    /** Disabled in this fork; never reports owner identifiers off-machine. */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;

    /** Disabled in this fork; never observes or reports owner identifiers off-machine. */
    readonly watchOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/telemetry/AnalyticsService") {}

/** Which closed-enum property names an event's feature and variant; nothing else is kept. */
const DIMENSION_PROPERTIES: Readonly<
  Record<string, { readonly feature?: string; readonly variant?: string }>
> = {
  "feature.used": { feature: "feature", variant: "variant" },
  "client.thread.started": { variant: "workspaceStrategy" },
  "mcp.tool.invoked": { feature: "tool" },
  "mcp.delegated_task.finished": { feature: "targetProvider", variant: "status" },
  "provider.turn.completed": { feature: "provider" },
  "provider.request.completed": { feature: "provider" },
  "agent.feedback": { variant: "kind" },
};

const stringProperty = (
  properties: Readonly<Record<string, unknown>> | undefined,
  name: string | undefined,
) => {
  const value = name === undefined ? undefined : properties?.[name];
  return typeof value === "string" ? value : undefined;
};

const usageDimensions = (
  event: string,
  properties?: Readonly<Record<string, unknown>>,
): FeatureUsageCounter.UsageDimensions => {
  const names = DIMENSION_PROPERTIES[event];
  return {
    event,
    feature: stringProperty(properties, names?.feature),
    variant: stringProperty(properties, names?.variant),
    surface: stringProperty(properties, "surface"),
  };
};

/** @public */
export const make = Effect.gen(function* () {
  const counter = yield* Effect.serviceOption(FeatureUsageCounter.FeatureUsageCounter);
  return AnalyticsService.of({
    status: Effect.succeed(DISABLED_STATUS),
    statusChanges: Stream.empty,
    record: Effect.fn("AnalyticsService.record")(function* (event, properties) {
      if (Option.isSome(counter)) {
        yield* counter.value.count(usageDimensions(event, properties));
      }
      return false;
    }),
    recordError: Effect.fn("AnalyticsService.recordError")(() => Effect.succeed(false)),
    setTier: Effect.fn("AnalyticsService.setTier")(() => Effect.succeed(DISABLED_STATUS)),
    flush: Option.isSome(counter) ? counter.value.flush : Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(function* () {}),
    watchOwners: Effect.fn("AnalyticsService.watchOwners")(function* () {}),
  });
});

export const layer = Layer.effect(AnalyticsService, make);
