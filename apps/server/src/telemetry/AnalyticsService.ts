// Local fork: analytics never leave the machine. Every client event, owner report and
// feedback report reaches this service, which only feeds the local feature usage counter.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as FeatureUsageCounter from "./FeatureUsageCounter.ts";
import type { TelemetryOwner } from "./Identify.ts";

export class AnalyticsService extends Context.Service<
  AnalyticsService,
  {
    /** Whether the event was queued to send; false when telemetry is off. */
    readonly record: (
      event: string,
      properties?: Readonly<Record<string, unknown>>,
      options?: { readonly anonymous?: boolean },
    ) => Effect.Effect<boolean>;

    readonly flush: Effect.Effect<void>;

    /**
     * Records `install.owner_observed` for each owner of this install that the
     * server read itself or a connecting client reported. Each owner is sent once
     * per server process, so reconnects and repeated reads are free.
     */
    readonly recordOwners: (
      owners: ReadonlyArray<TelemetryOwner>,
      observedBy: "server" | "client",
    ) => Effect.Effect<void>;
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
    record: Effect.fn("AnalyticsService.record")(function* (event, properties) {
      if (Option.isSome(counter)) {
        yield* counter.value.count(usageDimensions(event, properties));
      }
      return false;
    }),
    flush: Option.isSome(counter) ? counter.value.flush : Effect.void,
    recordOwners: Effect.fn("AnalyticsService.recordOwners")(function* () {}),
  });
});

export const layer = Layer.effect(AnalyticsService, make);
