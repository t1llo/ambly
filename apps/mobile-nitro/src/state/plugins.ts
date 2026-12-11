import { createEnvironmentPluginAtoms } from "@t3tools/client-runtime/state/plugins";

import { connectionAtomRuntime } from "../connection/runtime.ts";

/** Live plugin snapshots, events, logs, and management commands per environment. */
export const pluginEnvironment = createEnvironmentPluginAtoms(connectionAtomRuntime);
