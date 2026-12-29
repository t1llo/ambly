import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import { BROWSER_EXTENSION_WS_METHODS } from "@t3tools/contracts/browserExtension";

import { connectionAtomRuntime } from "../connection/runtime";

export const browserExtensionEnvironment = {
  status: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "ambly:browser-extension:status",
    tag: BROWSER_EXTENSION_WS_METHODS.status,
  }),
  pairingCode: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "ambly:browser-extension:pairing-code",
    tag: BROWSER_EXTENSION_WS_METHODS.pairingCode,
  }),
};
