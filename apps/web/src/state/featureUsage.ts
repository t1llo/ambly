import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import { AMBLY_USAGE_WS_METHODS } from "@t3tools/contracts/amblyUsage";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { registerFeatureUsageSender } from "../lib/featureUsage";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "./primaryEnvironment";
import { readEnvironmentScope } from "./session";

export const featureUsageEnvironment = {
  record: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "ambly:usage:record",
    tag: AMBLY_USAGE_WS_METHODS.record,
  }),
  update: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "ambly:usage:update",
    tag: AMBLY_USAGE_WS_METHODS.update,
  }),
  status: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "ambly:usage:status",
    tag: AMBLY_USAGE_WS_METHODS.status,
  }),
};

function targetUsageEnvironmentId(): EnvironmentId | null {
  const localId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (localId !== null && readEnvironmentScope(localId, AuthOrchestrationOperateScope)) {
    return localId;
  }
  const catalog = appAtomRegistry.get(environmentCatalog.catalogValueAtom);
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    if (readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)) {
      return environmentId;
    }
  }
  return null;
}

export function startFeatureUsageReporter(): void {
  registerFeatureUsageSender(async (input) => {
    const environmentId = targetUsageEnvironmentId();
    if (environmentId === null) return null;
    const result = await runAtomCommand(
      appAtomRegistry,
      featureUsageEnvironment.record,
      { environmentId, input },
      { reportFailure: false, reportDefect: false },
    );
    return result._tag === "Success" ? result.value : null;
  });
}
