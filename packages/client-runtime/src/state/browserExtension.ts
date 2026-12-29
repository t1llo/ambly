import { BROWSER_EXTENSION_WS_METHODS } from "@t3tools/contracts/browserExtension";
import type * as Atom from "effect/reactivity/Atom";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

export function createBrowserExtensionEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    status: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "ambly:browser-extension:status",
      tag: BROWSER_EXTENSION_WS_METHODS.status,
    }),
    subscribe: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "ambly:browser-extension:subscribe",
      tag: BROWSER_EXTENSION_WS_METHODS.subscribe,
      idleTtlMs: 30_000,
    }),
    pairingCode: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:pairing-code",
      tag: BROWSER_EXTENSION_WS_METHODS.pairingCode,
    }),
    revealExtensionFolder: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:reveal-extension-folder",
      tag: BROWSER_EXTENSION_WS_METHODS.revealExtensionFolder,
    }),
    reloadExtension: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:reload-extension",
      tag: BROWSER_EXTENSION_WS_METHODS.reloadExtension,
    }),
    focusTab: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:focus-tab",
      tag: BROWSER_EXTENSION_WS_METHODS.focusTab,
    }),
    closeTab: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:close-tab",
      tag: BROWSER_EXTENSION_WS_METHODS.closeTab,
    }),
    setPaused: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:set-paused",
      tag: BROWSER_EXTENSION_WS_METHODS.setPaused,
    }),
    unshareTab: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:unshare-tab",
      tag: BROWSER_EXTENSION_WS_METHODS.unshareTab,
    }),
    unpair: createEnvironmentRpcCommand(runtime, {
      label: "ambly:browser-extension:unpair",
      tag: BROWSER_EXTENSION_WS_METHODS.unpair,
    }),
  };
}
