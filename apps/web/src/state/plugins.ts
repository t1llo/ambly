import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentPluginAtoms } from "@t3tools/client-runtime/state/plugins";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { PluginLogEntry, PluginRecord, PluginStateSnapshot } from "@t3tools/contracts/plugins";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";

const pluginEnvironment = createEnvironmentPluginAtoms(connectionAtomRuntime);

export const pluginStreamAtom = pluginEnvironment.pluginStreamAtom;
const pluginsSnapshotAtom = pluginEnvironment.pluginsSnapshotAtom;
export const pluginsListAtom = pluginEnvironment.pluginsListAtom;
export const pluginEventsAtom = pluginEnvironment.pluginEventsAtom;
const pluginLogsStreamAtom = pluginEnvironment.pluginLogsStreamAtom;
export const pluginsLogsQueryAtom = pluginEnvironment.pluginsLogsQueryAtom;

export const installPluginCommand = pluginEnvironment.installPlugin;
export const uninstallPluginCommand = pluginEnvironment.uninstallPlugin;
export const updatePluginConfigCommand = pluginEnvironment.updatePluginConfig;
export const reloadPluginCommand = pluginEnvironment.reloadPlugin;
export const updatePluginFromSourceCommand = pluginEnvironment.updatePluginFromSource;
export const callPluginRpcCommand = pluginEnvironment.callPluginRpc;
export const runPluginActionCommand = pluginEnvironment.runPluginAction;
export const fetchPluginAssetText = pluginEnvironment.fetchPluginAssetText;

const EMPTY_PLUGIN_SNAPSHOT_ATOM = Atom.make<PluginStateSnapshot | null>(null).pipe(
  Atom.withLabel("web-plugins:snapshot:empty"),
);
const EMPTY_PLUGIN_RECORDS: ReadonlyArray<PluginRecord> = Object.freeze([]);
const EMPTY_PLUGIN_RECORDS_ATOM = Atom.make(EMPTY_PLUGIN_RECORDS).pipe(
  Atom.withLabel("web-plugins:list:empty"),
);
const EMPTY_PLUGIN_LOGS: ReadonlyArray<PluginLogEntry> = Object.freeze([]);
const EMPTY_PLUGIN_LOGS_ATOM = Atom.make(EMPTY_PLUGIN_LOGS).pipe(
  Atom.withLabel("web-plugins:logs:empty"),
);

export function usePluginsSnapshot(
  environmentId: EnvironmentId | null,
): PluginStateSnapshot | null {
  return useAtomValue(
    environmentId === null ? EMPTY_PLUGIN_SNAPSHOT_ATOM : pluginsSnapshotAtom(environmentId),
  );
}

export function usePluginsList(environmentId: EnvironmentId | null): ReadonlyArray<PluginRecord> {
  return useAtomValue(
    environmentId === null ? EMPTY_PLUGIN_RECORDS_ATOM : pluginsListAtom(environmentId),
  );
}

export function usePluginLogsStream(
  environmentId: EnvironmentId | null,
): ReadonlyArray<PluginLogEntry> {
  return useAtomValue(
    environmentId === null ? EMPTY_PLUGIN_LOGS_ATOM : pluginLogsStreamAtom(environmentId),
  );
}
