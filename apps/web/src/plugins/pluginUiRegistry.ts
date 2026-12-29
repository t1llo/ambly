import { ProjectId, type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isPluginActiveForProject,
  type PluginEventMessage,
  type PluginId,
  type PluginRecord,
} from "@t3tools/contracts/plugins";
import { create } from "zustand";

import type { BrowserDefaults } from "../browser/browserDefaults";
import type {
  PluginBrowserDefaultsOverrideReg,
  PluginBrowserSettingsSectionReg,
  PluginBrowserToolbarActionReg,
  PluginChatBannerReg,
  PluginChatHeaderWidgetReg,
  PluginCommandReg,
  PluginComposerActionReg,
  PluginContextActionReg,
  PluginDispose,
  PluginEventListener,
  PluginGlobalHostReg,
  PluginKeybindingReg,
  PluginLinkInterceptorReg,
  PluginMessageActionReg,
  PluginProjectSettingsSectionReg,
  PluginRegistrationBase,
  PluginRightPanelSurfaceReg,
  PluginSettingsPageReg,
  PluginSidebarFooterPillReg,
  PluginSidebarNavItemReg,
  PluginSidebarOverrideReg,
  PluginSidebarSectionReg,
  PluginSlashCommandReg,
  PluginStylesheetReg,
  PluginSubagentDecoratorReg,
  PluginThreadBadgeReg,
  PluginThreadDetailsBlockReg,
  PluginToolRendererReg,
  PluginViewReg,
  ScopedPluginRecord,
} from "./pluginTypes";

export interface PluginRegistryBuckets {
  readonly sidebarSections: ReadonlyArray<PluginSidebarSectionReg>;
  readonly sidebarOverrides: ReadonlyArray<PluginSidebarOverrideReg>;
  readonly sidebarNavItems: ReadonlyArray<PluginSidebarNavItemReg>;
  readonly sidebarFooterPills: ReadonlyArray<PluginSidebarFooterPillReg>;
  readonly threadBadges: ReadonlyArray<PluginThreadBadgeReg>;
  readonly contextActions: ReadonlyArray<PluginContextActionReg>;
  readonly rightPanelSurfaces: ReadonlyArray<PluginRightPanelSurfaceReg>;
  readonly threadDetailsBlocks: ReadonlyArray<PluginThreadDetailsBlockReg>;
  readonly chatHeaderWidgets: ReadonlyArray<PluginChatHeaderWidgetReg>;
  readonly chatBanners: ReadonlyArray<PluginChatBannerReg>;
  readonly composerActions: ReadonlyArray<PluginComposerActionReg>;
  readonly slashCommands: ReadonlyArray<PluginSlashCommandReg>;
  readonly messageActions: ReadonlyArray<PluginMessageActionReg>;
  readonly toolRenderers: ReadonlyArray<PluginToolRendererReg>;
  readonly subagentDecorators: ReadonlyArray<PluginSubagentDecoratorReg>;
  readonly views: ReadonlyArray<PluginViewReg>;
  readonly globalHosts: ReadonlyArray<PluginGlobalHostReg>;
  readonly browserDefaultsOverrides: ReadonlyArray<PluginBrowserDefaultsOverrideReg>;
  readonly browserSettingsSections: ReadonlyArray<PluginBrowserSettingsSectionReg>;
  readonly browserToolbarActions: ReadonlyArray<PluginBrowserToolbarActionReg>;
  readonly linkInterceptors: ReadonlyArray<PluginLinkInterceptorReg>;
  readonly settingsPages: ReadonlyArray<PluginSettingsPageReg>;
  readonly projectSettingsSections: ReadonlyArray<PluginProjectSettingsSectionReg>;
  readonly commands: ReadonlyArray<PluginCommandReg>;
  readonly keybindings: ReadonlyArray<PluginKeybindingReg>;
  readonly stylesheets: ReadonlyArray<PluginStylesheetReg>;
}

export type PluginRegistryBucketKey = keyof PluginRegistryBuckets;

export interface ActivePluginModalView {
  readonly environmentId?: EnvironmentId;
  readonly pluginId: PluginId;
  readonly viewPath: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface PluginUiRegistryState extends PluginRegistryBuckets {
  readonly pluginRecords: Readonly<Record<string, ScopedPluginRecord>>;
  readonly loadedRevisions: Readonly<Record<string, string>>;
  readonly clientErrors: Readonly<Record<string, string>>;
  readonly activeModalView: ActivePluginModalView | null;
  readonly revision: number;
  readonly syncPluginRecords: (
    environmentId: EnvironmentId,
    records: ReadonlyArray<PluginRecord>,
  ) => void;
  readonly registerEntry: <K extends PluginRegistryBucketKey>(
    bucket: K,
    entry: PluginRegistryBuckets[K][number],
  ) => PluginDispose;
  readonly clearPlugin: (environmentId: EnvironmentId, pluginId: PluginId) => void;
  readonly clearEnvironment: (environmentId: EnvironmentId) => void;
  readonly setLoadedRevision: (
    environmentId: EnvironmentId,
    pluginId: PluginId,
    revision: string | null,
  ) => void;
  readonly setClientError: (
    environmentId: EnvironmentId,
    pluginId: PluginId,
    error: string | null,
  ) => void;
  readonly setActiveModalView: (view: ActivePluginModalView | null) => void;
  readonly bumpRevision: () => void;
}

const BUCKET_KEYS: ReadonlyArray<PluginRegistryBucketKey> = [
  "sidebarSections",
  "sidebarOverrides",
  "sidebarNavItems",
  "sidebarFooterPills",
  "threadBadges",
  "contextActions",
  "rightPanelSurfaces",
  "threadDetailsBlocks",
  "chatHeaderWidgets",
  "chatBanners",
  "composerActions",
  "slashCommands",
  "messageActions",
  "toolRenderers",
  "subagentDecorators",
  "views",
  "globalHosts",
  "browserDefaultsOverrides",
  "browserSettingsSections",
  "browserToolbarActions",
  "linkInterceptors",
  "settingsPages",
  "projectSettingsSections",
  "commands",
  "keybindings",
  "stylesheets",
];

const INITIAL_BUCKETS: PluginRegistryBuckets = {
  sidebarSections: [],
  sidebarOverrides: [],
  sidebarNavItems: [],
  sidebarFooterPills: [],
  threadBadges: [],
  contextActions: [],
  rightPanelSurfaces: [],
  threadDetailsBlocks: [],
  chatHeaderWidgets: [],
  chatBanners: [],
  composerActions: [],
  slashCommands: [],
  messageActions: [],
  toolRenderers: [],
  subagentDecorators: [],
  views: [],
  globalHosts: [],
  browserDefaultsOverrides: [],
  browserSettingsSections: [],
  browserToolbarActions: [],
  linkInterceptors: [],
  settingsPages: [],
  projectSettingsSections: [],
  commands: [],
  keybindings: [],
  stylesheets: [],
};

export function pluginRecordKey(environmentId: EnvironmentId, pluginId: PluginId): string {
  return `${environmentId}:${pluginId}`;
}

export function normalizePluginViewPath(viewPath: string): string {
  return viewPath.trim().replace(/^\/+|\/+$/g, "");
}

export function resolvePluginViewProjectId(
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  environmentId: EnvironmentId | null,
  pluginId: PluginId,
  explicitProjectId: ProjectId | null,
  paramProjectId?: string,
): ProjectId | null {
  const trimmedParam = paramProjectId?.trim();
  if (trimmedParam) {
    return ProjectId.make(trimmedParam);
  }
  if (explicitProjectId !== null) {
    return explicitProjectId;
  }
  const direct =
    environmentId !== null ? pluginRecords[pluginRecordKey(environmentId, pluginId)] : undefined;
  const record =
    direct ??
    Object.values(pluginRecords).find(
      (candidate) => candidate.id === pluginId && candidate.enabled && candidate.trusted,
    );
  if (record?.enabled && record.scope.kind === "projects" && record.scope.projectIds.length > 0) {
    return record.scope.projectIds[0] ?? null;
  }
  return null;
}

function sameEntryKey(left: PluginRegistrationBase, right: PluginRegistrationBase): boolean {
  return (
    left.environmentId === right.environmentId &&
    left.pluginId === right.pluginId &&
    left.id === right.id
  );
}

function insertOrderedEntry<T extends PluginRegistrationBase>(
  existing: ReadonlyArray<T>,
  entry: T,
): ReadonlyArray<T> {
  const withoutSame = existing.filter((candidate) => !sameEntryKey(candidate, entry));
  const next = [...withoutSame, entry];
  next.sort((left, right) => (left.order ?? 0) - (right.order ?? 0));
  return next;
}

function omitRecordKey<V>(
  record: Readonly<Record<string, V>>,
  key: string,
): Readonly<Record<string, V>> {
  if (!Object.hasOwn(record, key)) return record;
  const next: Record<string, V> = {};
  for (const [candidateKey, value] of Object.entries(record)) {
    if (candidateKey !== key) {
      next[candidateKey] = value;
    }
  }
  return next;
}

function omitEnvironmentPrefix<V>(
  record: Readonly<Record<string, V>>,
  environmentId: EnvironmentId,
): Readonly<Record<string, V>> {
  const prefix = `${environmentId}:`;
  let changed = false;
  const next: Record<string, V> = {};
  for (const [candidateKey, value] of Object.entries(record)) {
    if (candidateKey.startsWith(prefix)) {
      changed = true;
    } else {
      next[candidateKey] = value;
    }
  }
  return changed ? next : record;
}

export const usePluginUiRegistry = create<PluginUiRegistryState>((set) => ({
  ...INITIAL_BUCKETS,
  pluginRecords: {},
  loadedRevisions: {},
  clientErrors: {},
  activeModalView: null,
  revision: 0,

  syncPluginRecords: (environmentId, records) => {
    set((state) => {
      const prefix = `${environmentId}:`;
      const nextRecords: Record<string, ScopedPluginRecord> = {};
      for (const [key, value] of Object.entries(state.pluginRecords)) {
        if (!key.startsWith(prefix)) {
          nextRecords[key] = value;
        }
      }
      for (const record of records) {
        const key = pluginRecordKey(environmentId, record.id);
        nextRecords[key] = { ...record, environmentId };
      }
      return {
        pluginRecords: nextRecords,
        revision: state.revision + 1,
      };
    });
  },

  registerEntry: (bucket, entry) => {
    let disposed = false;
    set((state) => ({
      [bucket]: insertOrderedEntry(
        state[bucket] as ReadonlyArray<PluginRegistrationBase>,
        entry as PluginRegistrationBase,
      ),
      revision: state.revision + 1,
    }));

    return () => {
      if (disposed) return;
      disposed = true;
      set((state) => {
        const current = state[bucket] as ReadonlyArray<PluginRegistrationBase>;
        const filtered = current.filter((candidate) => candidate !== entry);
        if (filtered.length === current.length) return state;
        return {
          [bucket]: filtered,
          revision: state.revision + 1,
        };
      });
    };
  },

  clearPlugin: (environmentId, pluginId) => {
    const key = pluginRecordKey(environmentId, pluginId);
    set((state) => {
      const patch: Partial<PluginUiRegistryState> = {
        loadedRevisions: omitRecordKey(state.loadedRevisions, key),
        clientErrors: omitRecordKey(state.clientErrors, key),
        activeModalView:
          state.activeModalView?.pluginId === pluginId &&
          (state.activeModalView.environmentId === undefined ||
            state.activeModalView.environmentId === environmentId)
            ? null
            : state.activeModalView,
        revision: state.revision + 1,
      };
      const mutablePatch = patch as Record<string, unknown>;
      for (const bucketKey of BUCKET_KEYS) {
        const current = state[bucketKey] as ReadonlyArray<PluginRegistrationBase>;
        const filtered = current.filter(
          (entry) => !(entry.environmentId === environmentId && entry.pluginId === pluginId),
        );
        if (filtered.length !== current.length) {
          mutablePatch[bucketKey] = filtered;
        }
      }
      return patch;
    });
  },

  clearEnvironment: (environmentId) => {
    set((state) => {
      const patch: Partial<PluginUiRegistryState> = {
        pluginRecords: omitEnvironmentPrefix(state.pluginRecords, environmentId),
        loadedRevisions: omitEnvironmentPrefix(state.loadedRevisions, environmentId),
        clientErrors: omitEnvironmentPrefix(state.clientErrors, environmentId),
        activeModalView:
          state.activeModalView?.environmentId === environmentId ? null : state.activeModalView,
        revision: state.revision + 1,
      };
      const mutablePatch = patch as Record<string, unknown>;
      for (const bucketKey of BUCKET_KEYS) {
        const current = state[bucketKey] as ReadonlyArray<PluginRegistrationBase>;
        const filtered = current.filter((entry) => entry.environmentId !== environmentId);
        if (filtered.length !== current.length) {
          mutablePatch[bucketKey] = filtered;
        }
      }
      return patch;
    });
  },

  setLoadedRevision: (environmentId, pluginId, revisionValue) => {
    const key = pluginRecordKey(environmentId, pluginId);
    set((state) => {
      if (revisionValue === null) {
        if (!Object.hasOwn(state.loadedRevisions, key)) return state;
        return {
          loadedRevisions: omitRecordKey(state.loadedRevisions, key),
          revision: state.revision + 1,
        };
      }
      if (state.loadedRevisions[key] === revisionValue) return state;
      return {
        loadedRevisions: { ...state.loadedRevisions, [key]: revisionValue },
        revision: state.revision + 1,
      };
    });
  },

  setClientError: (environmentId, pluginId, error) => {
    const key = pluginRecordKey(environmentId, pluginId);
    set((state) => {
      if (error === null) {
        if (!Object.hasOwn(state.clientErrors, key)) return state;
        return {
          clientErrors: omitRecordKey(state.clientErrors, key),
          revision: state.revision + 1,
        };
      }
      if (state.clientErrors[key] === error) return state;
      return {
        clientErrors: { ...state.clientErrors, [key]: error },
        revision: state.revision + 1,
      };
    });
  },

  setActiveModalView: (view) => {
    set((state) => ({
      activeModalView: view,
      revision: state.revision + 1,
    }));
  },

  bumpRevision: () => {
    set((state) => ({ revision: state.revision + 1 }));
  },
}));

export function isRegistrationActiveForContext(
  reg: Pick<PluginRegistrationBase, "environmentId" | "pluginId">,
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  activeEnvironmentId: EnvironmentId | null | undefined,
  activeProjectId: ProjectId | null | undefined,
): boolean {
  if (activeEnvironmentId != null && reg.environmentId !== activeEnvironmentId) {
    return false;
  }
  const key = pluginRecordKey(reg.environmentId, reg.pluginId);
  const record = Object.hasOwn(pluginRecords, key) ? pluginRecords[key] : undefined;
  if (record === undefined || !record.enabled) {
    return false;
  }
  return isPluginActiveForProject(record, activeProjectId);
}

export function selectScopedBrowserDefaults(
  overrides: ReadonlyArray<PluginBrowserDefaultsOverrideReg>,
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  environmentId: EnvironmentId | null | undefined,
  projectId: ProjectId | null | undefined,
  baseDefaults: BrowserDefaults,
): BrowserDefaults {
  const active = overrides
    .filter((entry) =>
      isRegistrationActiveForContext(entry, pluginRecords, environmentId, projectId),
    )
    .toSorted((left, right) => (left.priority ?? 0) - (right.priority ?? 0));
  if (active.length === 0) return baseDefaults;

  let current = baseDefaults;
  for (const entry of active) {
    let patch: Partial<BrowserDefaults> | null | undefined;
    if (typeof entry.override === "function") {
      try {
        patch = entry.override(current, {
          environmentId: entry.environmentId,
          projectId: projectId ?? null,
          threadId: null,
        });
      } catch {
        patch = null;
      }
    } else {
      patch = entry.override;
    }
    if (!patch) continue;
    current = {
      viewport: patch.viewport ?? current.viewport,
      zoomFactor: patch.zoomFactor ?? current.zoomFactor,
      appearance: patch.appearance ?? current.appearance,
      autoShowFloatingPreview: patch.autoShowFloatingPreview ?? current.autoShowFloatingPreview,
      profiles: patch.profiles ?? current.profiles,
      profileId: patch.profileId ?? current.profileId,
    };
  }
  return current;
}

function matchesToolRenderer(
  renderer: PluginToolRendererReg,
  toolName: string | null | undefined,
  itemType: string | null | undefined,
): boolean {
  if (renderer.match !== undefined) {
    try {
      return renderer.match(toolName, itemType);
    } catch {
      return false;
    }
  }
  const hasToolFilter = (renderer.toolNames?.length ?? 0) > 0;
  const hasTypeFilter = (renderer.itemTypes?.length ?? 0) > 0;
  if (!hasToolFilter && !hasTypeFilter) return false;
  if (hasToolFilter && (toolName == null || !renderer.toolNames!.includes(toolName))) {
    return false;
  }
  if (hasTypeFilter && (itemType == null || !renderer.itemTypes!.includes(itemType))) {
    return false;
  }
  return true;
}

export function findMatchingPluginToolRenderer(
  renderers: ReadonlyArray<PluginToolRendererReg>,
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  environmentId: EnvironmentId | null | undefined,
  projectId: ProjectId | null | undefined,
  toolName: string | null | undefined,
  itemType: string | null | undefined,
): PluginToolRendererReg | null {
  const candidates = renderers
    .filter((entry) =>
      isRegistrationActiveForContext(entry, pluginRecords, environmentId, projectId),
    )
    .toSorted((left, right) => (right.priority ?? 0) - (left.priority ?? 0));

  for (const candidate of candidates) {
    if (matchesToolRenderer(candidate, toolName, itemType)) {
      return candidate;
    }
  }
  return null;
}

export interface PluginEventBus {
  readonly subscribe: (
    environmentId: EnvironmentId,
    pluginId: PluginId,
    channel: string,
    listener: PluginEventListener,
  ) => PluginDispose;
  readonly emit: (environmentId: EnvironmentId, event: PluginEventMessage) => void;
  readonly clearPlugin: (environmentId: EnvironmentId, pluginId: PluginId) => void;
  readonly clearEnvironment: (environmentId: EnvironmentId) => void;
}

function createPluginEventBus(): PluginEventBus {
  const listenersByPlugin = new Map<string, Map<string, Set<PluginEventListener>>>();

  const dispatchChannel = (
    channelMap: Map<string, Set<PluginEventListener>>,
    channel: string,
    event: PluginEventMessage,
  ) => {
    const channelListeners = channelMap.get(channel);
    if (!channelListeners) return;
    for (const listener of Array.from(channelListeners)) {
      try {
        listener(event);
      } catch (error) {
        console.error(`[plugins] event listener error for ${event.pluginId}:${channel}`, error);
      }
    }
  };

  return {
    subscribe: (environmentId, pluginId, channel, listener) => {
      const key = pluginRecordKey(environmentId, pluginId);
      let channelMap = listenersByPlugin.get(key);
      if (!channelMap) {
        channelMap = new Map();
        listenersByPlugin.set(key, channelMap);
      }
      let set = channelMap.get(channel);
      if (!set) {
        set = new Set();
        channelMap.set(channel, set);
      }
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) {
          channelMap.delete(channel);
        }
        if (channelMap.size === 0) {
          listenersByPlugin.delete(key);
        }
      };
    },

    emit: (environmentId, event) => {
      const key = pluginRecordKey(environmentId, event.pluginId);
      const channelMap = listenersByPlugin.get(key);
      if (!channelMap) return;
      dispatchChannel(channelMap, event.channel, event);
      if (event.channel !== "*") {
        dispatchChannel(channelMap, "*", event);
      }
    },

    clearPlugin: (environmentId, pluginId) => {
      listenersByPlugin.delete(pluginRecordKey(environmentId, pluginId));
    },

    clearEnvironment: (environmentId) => {
      const prefix = `${environmentId}:`;
      for (const key of listenersByPlugin.keys()) {
        if (key.startsWith(prefix)) {
          listenersByPlugin.delete(key);
        }
      }
    },
  };
}

export const pluginEventBus: PluginEventBus = createPluginEventBus();

export interface PluginHostControllers {
  navigateRoute?: (to: string) => void;
  openRightPanelSurface?: (input: {
    readonly environmentId: EnvironmentId;
    readonly pluginId: PluginId;
    readonly surfaceId: string;
    readonly params?: Readonly<Record<string, unknown>>;
  }) => void;
  closeRightPanelSurface?: (input: {
    readonly environmentId: EnvironmentId;
    readonly pluginId: PluginId;
    readonly surfaceId: string;
  }) => void;
}

const pluginHostControllers: PluginHostControllers = {};

export function registerPluginHostControllers(
  controllers: Partial<PluginHostControllers>,
): PluginDispose {
  const keys = Object.keys(controllers) as Array<keyof PluginHostControllers>;
  for (const key of keys) {
    if (controllers[key] !== undefined) {
      pluginHostControllers[key] = controllers[key] as never;
    }
  }
  return () => {
    for (const key of keys) {
      if (pluginHostControllers[key] === controllers[key]) {
        delete pluginHostControllers[key];
      }
    }
  };
}

export function getPluginHostControllers(): Readonly<PluginHostControllers> {
  return pluginHostControllers;
}
