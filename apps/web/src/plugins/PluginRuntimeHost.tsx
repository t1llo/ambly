import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { SequencedPluginEvent } from "@t3tools/client-runtime/state/plugins";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { KeybindingShortcut, KeybindingWhenNode } from "@t3tools/contracts/keybindings";
import {
  isPluginActiveForProject,
  resolvePluginEffectiveSettings,
  type PluginId,
  type PluginManifest,
  type PluginRecord,
} from "@t3tools/contracts/plugins";
import {
  createKeybindingShortcutMatcher,
  isMacPlatform,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import { useRouter } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { useEffect } from "react";

import { openCommandPalette } from "../commandPaletteBus";
import { getKeyboardLayoutMap } from "@t3tools/shared/keyboardLayout";
import { isEditableFocused } from "../lib/editableFocus";
import { isPreviewFocused } from "../lib/previewFocus";
import { isTerminalFocused } from "../lib/terminalFocus";
import { readLocalApi } from "../localApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { blockConfirmationShortcut, registerCommands } from "../shortcuts/dispatcher";
import { readProjects, readThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds } from "../state/environments";
import {
  callPluginRpcCommand,
  fetchPluginAssetText,
  pluginEventsAtom,
  pluginsListAtom,
  runPluginActionCommand,
  updatePluginConfigCommand,
} from "../state/plugins";
import { installAmblyPluginHostBridge } from "./pluginHostBridge";
import type {
  AmblyClientPluginHost,
  AmblyClientPluginModule,
  PluginDispose,
  PluginHostContextSnapshot,
  PluginKeybindingReg,
  PluginRegistrationBase,
  PluginRegistrationInput,
  PluginStylesheetReg,
  PluginUiContext,
} from "./pluginTypes";
import {
  getPluginHostControllers,
  isRegistrationActiveForContext,
  normalizePluginViewPath,
  pluginEventBus,
  pluginRecordKey,
  registerPluginHostControllers,
  usePluginUiRegistry,
  type PluginRegistryBucketKey,
  type PluginRegistryBuckets,
} from "./pluginUiRegistry";

export interface PluginRuntimeHostProps {
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadId: ThreadId | null;
}

interface ActivePluginInstance {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly revision: string;
  readonly disposers: Set<PluginDispose>;
  readonly deactivate?: (() => void | Promise<void>) | undefined;
}

interface ActiveUiContextState {
  activeEnvironmentId: EnvironmentId | null;
  activeProjectId: ProjectId | null;
  activeThreadId: ThreadId | null;
}

interface CompiledPluginKeybinding {
  readonly reg: PluginKeybindingReg;
  readonly shortcut: KeybindingShortcut;
  readonly whenAst: KeybindingWhenNode | null;
}

const activeInstances = new Map<string, ActivePluginInstance>();
const loadGenerationByKey = new Map<string, number>();
const inFlightRevisionByKey = new Map<string, string>();
const lastDispatchedSeqByEnv = new Map<EnvironmentId, number>();
const contextChangeListeners = new Set<() => void>();

const stylesheetCache = new Map<string, { css: string; sheet: CSSStyleSheet }>();
const managedPluginSheets = new Set<CSSStyleSheet>();

let registrationCounter = 0;

const activeUiContext: ActiveUiContextState = {
  activeEnvironmentId: null,
  activeProjectId: null,
  activeThreadId: null,
};

function readManifestClientBundle(manifest: PluginManifest) {
  // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- reads PluginManifest.client bundle metadata, not a raw RPC client
  return manifest.client;
}

function notifyContextChangeListeners(): void {
  for (const listener of Array.from(contextChangeListeners)) {
    try {
      listener();
    } catch (error) {
      console.error("[plugins] context subscriber threw", error);
    }
  }
}

function updateActiveUiContext(next: PluginRuntimeHostProps): void {
  if (
    activeUiContext.activeEnvironmentId === next.activeEnvironmentId &&
    activeUiContext.activeProjectId === next.activeProjectId &&
    activeUiContext.activeThreadId === next.activeThreadId
  ) {
    return;
  }
  activeUiContext.activeEnvironmentId = next.activeEnvironmentId;
  activeUiContext.activeProjectId = next.activeProjectId;
  activeUiContext.activeThreadId = next.activeThreadId;
  notifyContextChangeListeners();
}

function sanitizeRpcJsonValue(value: unknown, seen = new Set<object>()): unknown {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => sanitizeRpcJsonValue(item, seen));
    seen.delete(value);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = sanitizeRpcJsonValue(entry, seen);
  }
  seen.delete(value);
  return out;
}

function readPluginContextSnapshot(
  environmentId: EnvironmentId,
  pluginId: PluginId,
): PluginHostContextSnapshot {
  const key = pluginRecordKey(environmentId, pluginId);
  const pluginRecords = usePluginUiRegistry.getState().pluginRecords;
  const record = Object.hasOwn(pluginRecords, key) ? (pluginRecords[key] ?? null) : null;
  const projectId =
    activeUiContext.activeEnvironmentId === environmentId ? activeUiContext.activeProjectId : null;
  const threadId =
    activeUiContext.activeEnvironmentId === environmentId ? activeUiContext.activeThreadId : null;
  return {
    environmentId,
    activeEnvironmentId: activeUiContext.activeEnvironmentId,
    projectId,
    threadId,
    record,
    effectiveSettings: record ? resolvePluginEffectiveSettings(record, projectId) : {},
  };
}

function buildPluginViewUrl(
  pluginId: PluginId,
  viewPath: string,
  params?: Readonly<Record<string, string>>,
): string {
  const normalized = normalizePluginViewPath(viewPath);
  const basePath =
    normalized.length > 0
      ? `/plugins/${encodeURIComponent(pluginId)}/${normalized}`
      : `/plugins/${encodeURIComponent(pluginId)}`;
  if (!params || Object.keys(params).length === 0) return basePath;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    search.set(key, value);
  }
  return `${basePath}?${search.toString()}`;
}

function buildPluginHost(
  environmentId: EnvironmentId,
  pluginId: PluginId,
  manifest: PluginManifest,
  revision: string,
  disposers: Set<PluginDispose>,
): AmblyClientPluginHost {
  const bridge = installAmblyPluginHostBridge();

  const trackDispose = (dispose: PluginDispose): PluginDispose => {
    let called = false;
    const wrapped: PluginDispose = () => {
      if (called) return;
      called = true;
      disposers.delete(wrapped);
      dispose();
    };
    disposers.add(wrapped);
    return wrapped;
  };

  const registerInBucket = <K extends PluginRegistryBucketKey>(
    bucket: K,
    spec: PluginRegistrationInput<PluginRegistryBuckets[K][number]>,
  ): PluginDispose => {
    const id = spec.id ?? `${pluginId}:${bucket}:${++registrationCounter}`;
    const entry = {
      ...spec,
      id,
      environmentId,
      pluginId,
    } as PluginRegistryBuckets[K][number];
    return trackDispose(usePluginUiRegistry.getState().registerEntry(bucket, entry));
  };

  return {
    version: 1,
    environmentId,
    pluginId,
    manifest,
    React: bridge.React,
    ReactDOM: bridge.ReactDOM,
    jsxRuntime: bridge.jsxRuntime,
    h: bridge.h,
    Fragment: bridge.Fragment,
    ui: bridge.ui,
    icons: bridge.icons,
    toast: bridge.toast,
    sidebar: {
      registerSection: (spec) => registerInBucket("sidebarSections", spec),
      registerOverride: (spec) => registerInBucket("sidebarOverrides", spec),
      registerNavItem: (spec) => registerInBucket("sidebarNavItems", spec),
      registerFooterPill: (spec) => registerInBucket("sidebarFooterPills", spec),
      registerThreadBadge: (spec) => registerInBucket("threadBadges", spec),
      registerContextAction: (spec) => registerInBucket("contextActions", spec),
    },
    rightPanel: {
      registerSurface: (spec) => registerInBucket("rightPanelSurfaces", spec),
      openSurface: (surfaceId, params) => {
        getPluginHostControllers().openRightPanelSurface?.({
          environmentId,
          pluginId,
          surfaceId,
          ...(params === undefined ? {} : { params }),
        });
      },
      closeSurface: (surfaceId) => {
        getPluginHostControllers().closeRightPanelSurface?.({
          environmentId,
          pluginId,
          surfaceId,
        });
      },
    },
    threadDetails: {
      registerBlock: (spec) => registerInBucket("threadDetailsBlocks", spec),
    },
    chat: {
      registerHeaderWidget: (spec) => registerInBucket("chatHeaderWidgets", spec),
      registerBanner: (spec) => registerInBucket("chatBanners", spec),
      registerComposerAction: (spec) => registerInBucket("composerActions", spec),
      registerSlashCommand: (spec) => registerInBucket("slashCommands", spec),
      registerMessageAction: (spec) => registerInBucket("messageActions", spec),
      registerToolRenderer: (spec) => registerInBucket("toolRenderers", spec),
      registerSubagentDecorator: (spec) => registerInBucket("subagentDecorators", spec),
    },
    routes: {
      registerView: (spec) =>
        registerInBucket("views", {
          ...spec,
          path: normalizePluginViewPath(spec.path),
        }),
    },
    overlays: {
      registerGlobalHost: (spec) => registerInBucket("globalHosts", spec),
    },
    browser: {
      registerDefaultsOverride: (spec) => registerInBucket("browserDefaultsOverrides", spec),
      registerSettingsSection: (spec) => registerInBucket("browserSettingsSections", spec),
      registerToolbarAction: (spec) => registerInBucket("browserToolbarActions", spec),
      registerLinkInterceptor: (spec) => registerInBucket("linkInterceptors", spec),
    },
    settings: {
      registerPage: (spec) => registerInBucket("settingsPages", spec),
      registerProjectSection: (spec) => registerInBucket("projectSettingsSections", spec),
      get: (projectId) => {
        const snapshot = readPluginContextSnapshot(environmentId, pluginId);
        if (!snapshot.record) return {};
        return resolvePluginEffectiveSettings(
          snapshot.record,
          projectId === undefined ? snapshot.projectId : projectId,
        );
      },
      update: async (settings, projectId) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          updatePluginConfigCommand,
          {
            environmentId,
            input:
              projectId != null
                ? { pluginId, projectId, projectSettings: settings }
                : { pluginId, settings },
          },
          { reportFailure: false },
        );
        if (result._tag !== "Success") {
          throw squashAtomCommandFailure(result);
        }
      },
    },
    commands: {
      register: (spec) => registerInBucket("commands", spec),
      openPalette: (detail) => openCommandPalette(detail),
    },
    keybindings: {
      register: (spec) => registerInBucket("keybindings", spec),
    },
    styles: {
      add: (css, options) =>
        registerInBucket("stylesheets", {
          css,
          ...(options?.id !== undefined ? { id: options.id } : {}),
          ...(options?.priority !== undefined ? { priority: options.priority } : {}),
          ...(options?.media !== undefined ? { media: options.media } : {}),
        }),
    },
    context: {
      get: () => readPluginContextSnapshot(environmentId, pluginId),
      subscribe: (listener) => {
        const wrapped = () => listener(readPluginContextSnapshot(environmentId, pluginId));
        contextChangeListeners.add(wrapped);
        return trackDispose(() => {
          contextChangeListeners.delete(wrapped);
        });
      },
    },
    navigation: {
      openView: (viewPath, params) => {
        const normalized = normalizePluginViewPath(viewPath);
        const state = usePluginUiRegistry.getState();
        const registered = state.views.find(
          (view) =>
            view.environmentId === environmentId &&
            view.pluginId === pluginId &&
            normalizePluginViewPath(view.path) === normalized,
        );
        if (registered?.modal) {
          state.setActiveModalView({
            environmentId,
            pluginId,
            viewPath: normalized,
            ...(params === undefined ? {} : { params }),
          });
          return;
        }
        const nextParams =
          params?.projectId !== undefined || activeUiContext.activeProjectId === null
            ? params
            : { ...params, projectId: activeUiContext.activeProjectId };
        getPluginHostControllers().navigateRoute?.(
          buildPluginViewUrl(pluginId, normalized, nextParams),
        );
      },
      openRoute: (to) => {
        getPluginHostControllers().navigateRoute?.(to);
      },
      openThread: (threadId, targetEnvironmentId) => {
        const targetEnv = targetEnvironmentId ?? environmentId;
        getPluginHostControllers().navigateRoute?.(
          `/${encodeURIComponent(targetEnv)}/${encodeURIComponent(threadId)}`,
        );
      },
      openExternal: async (url) => {
        const localApi = readLocalApi();
        if (localApi) {
          await localApi.shell.openExternal(url);
          return;
        }
        if (typeof window !== "undefined") {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      },
    },
    server: {
      call: async <T = unknown,>(
        method: string,
        payload?: unknown,
        options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
      ): Promise<T> => {
        const snapshot = readPluginContextSnapshot(environmentId, pluginId);
        const projectId = options?.projectId ?? snapshot.projectId ?? undefined;
        const threadId = options?.threadId ?? snapshot.threadId ?? undefined;
        const result = await runAtomCommand(
          appAtomRegistry,
          callPluginRpcCommand,
          {
            environmentId,
            input: {
              pluginId,
              method,
              ...(payload !== undefined ? { payload: sanitizeRpcJsonValue(payload) } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
              ...(threadId !== undefined ? { threadId } : {}),
            },
          },
          { reportFailure: false },
        );
        if (result._tag !== "Success") {
          throw squashAtomCommandFailure(result);
        }
        return result.value.result as T;
      },
      runAction: async <T = unknown,>(
        actionId: string,
        payload?: unknown,
        options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
      ): Promise<T> => {
        const snapshot = readPluginContextSnapshot(environmentId, pluginId);
        const projectId = options?.projectId ?? snapshot.projectId ?? undefined;
        const threadId = options?.threadId ?? snapshot.threadId ?? undefined;
        const result = await runAtomCommand(
          appAtomRegistry,
          runPluginActionCommand,
          {
            environmentId,
            input: {
              pluginId,
              actionId,
              ...(payload !== undefined ? { payload: sanitizeRpcJsonValue(payload) } : {}),
              ...(projectId !== undefined ? { projectId } : {}),
              ...(threadId !== undefined ? { threadId } : {}),
            },
          },
          { reportFailure: false },
        );
        if (result._tag !== "Success") {
          throw squashAtomCommandFailure(result);
        }
        return result.value.result as T;
      },
      onEvent: (channel, listener) =>
        trackDispose(pluginEventBus.subscribe(environmentId, pluginId, channel, listener)),
      fetchAssetText: (assetPath) =>
        Effect.runPromise(
          fetchPluginAssetText(appAtomRegistry, environmentId, pluginId, assetPath, revision),
        ),
    },
    app: {
      getProjects: () =>
        readProjects().filter((project) => project.environmentId === environmentId),
      getActiveProject: () => {
        if (
          activeUiContext.activeEnvironmentId !== environmentId ||
          !activeUiContext.activeProjectId
        ) {
          return null;
        }
        return (
          readProjects().find(
            (project) =>
              project.environmentId === environmentId &&
              project.id === activeUiContext.activeProjectId,
          ) ?? null
        );
      },
      getThreads: (projectId) =>
        readThreadShells().filter(
          (thread) =>
            thread.environmentId === environmentId &&
            (projectId == null || thread.projectId === projectId),
        ),
      getActiveThread: () => {
        if (
          activeUiContext.activeEnvironmentId !== environmentId ||
          !activeUiContext.activeThreadId
        ) {
          return null;
        }
        return (
          readThreadShells().find(
            (thread) =>
              thread.environmentId === environmentId &&
              thread.id === activeUiContext.activeThreadId,
          ) ?? null
        );
      },
      isActiveForProject: (projectId) => {
        const snapshot = readPluginContextSnapshot(environmentId, pluginId);
        if (!snapshot.record) return false;
        return isPluginActiveForProject(
          snapshot.record,
          projectId === undefined ? snapshot.projectId : projectId,
        );
      },
    },
  };
}

async function unloadPluginInstance(key: string): Promise<void> {
  const existing = activeInstances.get(key);
  if (!existing) return;
  activeInstances.delete(key);

  if (existing.deactivate) {
    try {
      await existing.deactivate();
    } catch (error) {
      console.error(`[plugins] deactivate failed for ${existing.pluginId}`, error);
    }
  }

  for (const dispose of Array.from(existing.disposers)) {
    try {
      dispose();
    } catch (error) {
      console.error(`[plugins] disposer failed for ${existing.pluginId}`, error);
    }
  }
  existing.disposers.clear();
  pluginEventBus.clearPlugin(existing.environmentId, existing.pluginId);
  usePluginUiRegistry.getState().clearPlugin(existing.environmentId, existing.pluginId);
}

async function importPluginModuleFromCode(code: string): Promise<AmblyClientPluginModule> {
  const blob = new Blob([code], { type: "text/javascript" });
  const blobUrl = URL.createObjectURL(blob);
  try {
    return (await import(/* @vite-ignore */ blobUrl)) as AmblyClientPluginModule;
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

async function loadAndActivatePlugin(
  environmentId: EnvironmentId,
  record: PluginRecord,
  targetRevision: string,
): Promise<void> {
  const clientBundle = readManifestClientBundle(record.manifest);
  const entryPath = clientBundle?.entry;
  if (!entryPath) return;

  installAmblyPluginHostBridge();
  const key = pluginRecordKey(environmentId, record.id);
  const generation = (loadGenerationByKey.get(key) ?? 0) + 1;
  loadGenerationByKey.set(key, generation);
  inFlightRevisionByKey.set(key, targetRevision);
  const isCurrent = () => loadGenerationByKey.get(key) === generation;

  usePluginUiRegistry.getState().setClientError(environmentId, record.id, null);

  try {
    const code = await Effect.runPromise(
      fetchPluginAssetText(appAtomRegistry, environmentId, record.id, entryPath, targetRevision),
    );
    const stylePaths = clientBundle?.styles ?? [];
    const fetchedStyles = await Promise.all(
      stylePaths.map(async (stylePath) => ({
        path: stylePath,
        css: await Effect.runPromise(
          fetchPluginAssetText(
            appAtomRegistry,
            environmentId,
            record.id,
            stylePath,
            targetRevision,
          ),
        ),
      })),
    );
    if (!isCurrent()) return;

    const mod = await importPluginModuleFromCode(code);
    if (!isCurrent()) return;

    await unloadPluginInstance(key);
    if (!isCurrent()) return;

    const disposers = new Set<PluginDispose>();
    for (const style of fetchedStyles) {
      const disposeStyle = usePluginUiRegistry.getState().registerEntry("stylesheets", {
        id: `manifest-style:${style.path}`,
        environmentId,
        pluginId: record.id,
        css: style.css,
        priority: -10,
      });
      disposers.add(disposeStyle);
    }

    const host = buildPluginHost(
      environmentId,
      record.id,
      record.manifest,
      targetRevision,
      disposers,
    );
    const activateFn = mod.activate ?? mod.default?.activate;
    const deactivateFn = mod.deactivate ?? mod.default?.deactivate;

    activeInstances.set(key, {
      environmentId,
      pluginId: record.id,
      revision: targetRevision,
      disposers,
      deactivate: deactivateFn,
    });

    const maybeDispose = typeof activateFn === "function" ? await activateFn(host) : undefined;
    if (typeof maybeDispose === "function") {
      disposers.add(maybeDispose);
    }

    if (!isCurrent()) {
      await unloadPluginInstance(key);
      return;
    }

    usePluginUiRegistry.getState().setLoadedRevision(environmentId, record.id, targetRevision);
  } catch (error) {
    if (!isCurrent()) return;
    await unloadPluginInstance(key);
    const message = error instanceof Error ? error.message : String(error);
    usePluginUiRegistry.getState().setClientError(environmentId, record.id, message);
    console.error(`[plugins] failed to load client bundle for "${record.id}"`, error);
  } finally {
    if (loadGenerationByKey.get(key) === generation) {
      inFlightRevisionByKey.delete(key);
    }
  }
}

function syncEnvironmentPlugins(
  environmentId: EnvironmentId,
  records: ReadonlyArray<PluginRecord>,
): void {
  const registry = usePluginUiRegistry.getState();
  registry.syncPluginRecords(environmentId, records);
  notifyContextChangeListeners();

  const desiredByKey = new Map<string, { record: PluginRecord; revision: string }>();
  for (const record of records) {
    if (!record.enabled || !record.hasClient || !readManifestClientBundle(record.manifest)?.entry) {
      continue;
    }
    const key = pluginRecordKey(environmentId, record.id);
    desiredByKey.set(key, {
      record,
      revision: record.clientRevision ?? String(record.revision),
    });
  }

  for (const [key, instance] of Array.from(activeInstances.entries())) {
    if (instance.environmentId !== environmentId) continue;
    if (!desiredByKey.has(key)) {
      loadGenerationByKey.set(key, (loadGenerationByKey.get(key) ?? 0) + 1);
      inFlightRevisionByKey.delete(key);
      void unloadPluginInstance(key);
    }
  }

  for (const [key, { record, revision }] of desiredByKey) {
    const loadedRevision = registry.loadedRevisions[key];
    const activeInstance = activeInstances.get(key);
    if (activeInstance?.revision === revision && loadedRevision === revision) {
      continue;
    }
    if (inFlightRevisionByKey.get(key) === revision) {
      continue;
    }
    void loadAndActivatePlugin(environmentId, record, revision);
  }
}

function teardownEnvironmentPlugins(environmentId: EnvironmentId): void {
  const prefix = `${environmentId}:`;
  for (const key of loadGenerationByKey.keys()) {
    if (key.startsWith(prefix)) {
      loadGenerationByKey.set(key, (loadGenerationByKey.get(key) ?? 0) + 1);
      inFlightRevisionByKey.delete(key);
    }
  }
  for (const [key, instance] of Array.from(activeInstances.entries())) {
    if (instance.environmentId === environmentId) {
      void unloadPluginInstance(key);
    }
  }
  lastDispatchedSeqByEnv.delete(environmentId);
  pluginEventBus.clearEnvironment(environmentId);
  usePluginUiRegistry.getState().clearEnvironment(environmentId);
}

function dispatchEnvironmentPluginEvents(
  environmentId: EnvironmentId,
  events: ReadonlyArray<SequencedPluginEvent>,
  records: ReadonlyArray<PluginRecord>,
): void {
  if (events.length === 0) return;
  let lastSeq = lastDispatchedSeqByEnv.get(environmentId) ?? 0;
  const recordById = new Map<PluginId, PluginRecord>();
  for (const record of records) {
    recordById.set(record.id, record);
  }
  for (const item of events) {
    if (item.seq <= lastSeq) continue;
    lastSeq = item.seq;
    const record = recordById.get(item.event.pluginId);
    if (!record || !record.enabled) continue;
    if (
      item.event.projectId !== undefined &&
      !isPluginActiveForProject(record, item.event.projectId)
    ) {
      continue;
    }
    pluginEventBus.emit(environmentId, item.event);
  }
  lastDispatchedSeqByEnv.set(environmentId, lastSeq);
}

function stylesheetEntryKey(reg: PluginRegistrationBase): string {
  return `${reg.environmentId}:${reg.pluginId}:${reg.id}`;
}

function syncAdoptedPluginStylesheets(activeSheets: ReadonlyArray<PluginStylesheetReg>): void {
  if (typeof document === "undefined" || typeof CSSStyleSheet === "undefined") return;
  const sorted = [...activeSheets].toSorted(
    (left, right) => (left.priority ?? 0) - (right.priority ?? 0),
  );
  const nextSheets: CSSStyleSheet[] = [];
  const activeKeys = new Set<string>();

  for (const reg of sorted) {
    const key = stylesheetEntryKey(reg);
    activeKeys.add(key);
    let cached = stylesheetCache.get(key);
    if (!cached) {
      const sheet = new CSSStyleSheet(reg.media ? { media: reg.media } : undefined);
      cached = { css: "", sheet };
      stylesheetCache.set(key, cached);
    }
    if (cached.css !== reg.css) {
      try {
        cached.sheet.replaceSync(reg.css);
        cached.css = reg.css;
      } catch (error) {
        console.error(`[plugins] invalid stylesheet in plugin "${reg.pluginId}"`, error);
        continue;
      }
    }
    nextSheets.push(cached.sheet);
  }

  for (const key of stylesheetCache.keys()) {
    if (!activeKeys.has(key)) {
      stylesheetCache.delete(key);
    }
  }

  const hostSheets = document.adoptedStyleSheets.filter((sheet) => !managedPluginSheets.has(sheet));
  managedPluginSheets.clear();
  for (const sheet of nextSheets) {
    managedPluginSheets.add(sheet);
  }
  document.adoptedStyleSheets = [...hostSheets, ...nextSheets];
}

function clearAdoptedPluginStylesheets(): void {
  if (typeof document === "undefined" || managedPluginSheets.size === 0) return;
  document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
    (sheet) => !managedPluginSheets.has(sheet),
  );
  managedPluginSheets.clear();
  stylesheetCache.clear();
}

function evaluateWhenAst(
  node: KeybindingWhenNode,
  context: Readonly<Record<string, boolean>>,
): boolean {
  switch (node.type) {
    case "identifier":
      if (node.name === "true") return true;
      if (node.name === "false") return false;
      return Object.hasOwn(context, node.name) && Boolean(context[node.name]);
    case "not":
      return !evaluateWhenAst(node.node, context);
    case "and":
      return evaluateWhenAst(node.left, context) && evaluateWhenAst(node.right, context);
    case "or":
      return evaluateWhenAst(node.left, context) || evaluateWhenAst(node.right, context);
  }
}

function shortcutHasModifier(shortcut: KeybindingShortcut): boolean {
  return shortcut.modKey || shortcut.metaKey || shortcut.ctrlKey || shortcut.altKey;
}

function runCompiledPluginKeybindings(
  bindings: ReadonlyArray<CompiledPluginKeybinding>,
  event: KeyboardEvent,
  context: PluginUiContext,
): boolean {
  if (event.isComposing || event.keyCode === 229) return false;
  const platform = typeof navigator !== "undefined" ? navigator.platform : "";
  const { matches } = createKeybindingShortcutMatcher(
    event,
    platform,
    getKeyboardLayoutMap(),
    false,
  );
  const focusContext = {
    terminalFocus: isTerminalFocused(),
    previewFocus: isPreviewFocused(),
    editableFocus: isEditableFocused(event.target),
    isMac: isMacPlatform(platform),
  };

  for (let index = bindings.length - 1; index >= 0; index -= 1) {
    const compiled = bindings[index];
    if (!compiled || !matches(compiled.shortcut)) continue;
    const { reg } = compiled;

    if (typeof reg.when === "function") {
      try {
        if (!reg.when(event, context)) continue;
      } catch {
        continue;
      }
    } else if (compiled.whenAst !== null) {
      if (!evaluateWhenAst(compiled.whenAst, focusContext)) continue;
    } else if (
      !shortcutHasModifier(compiled.shortcut) &&
      (focusContext.editableFocus || focusContext.terminalFocus)
    ) {
      continue;
    }

    if (blockConfirmationShortcut(event)) return true;
    if (reg.preventDefault !== false) {
      event.preventDefault();
      event.stopPropagation();
    }
    try {
      const handled = reg.handler(event, context);
      if (handled === false) continue;
    } catch (error) {
      console.error(`[plugins] keybinding handler error in "${reg.pluginId}"`, error);
    }
    return true;
  }
  return false;
}

function installScopedPluginKeybindings(
  activeBindings: ReadonlyArray<PluginKeybindingReg>,
  context: PluginUiContext | null,
): PluginDispose {
  if (activeBindings.length === 0 || context === null) {
    return () => {};
  }

  const bubbleBindings: CompiledPluginKeybinding[] = [];
  const captureBindings: CompiledPluginKeybinding[] = [];

  for (const reg of activeBindings) {
    const shortcut = parseKeybindingShortcut(reg.key);
    if (!shortcut) continue;
    const whenAst = typeof reg.when === "string" ? parseKeybindingWhenExpression(reg.when) : null;
    if (typeof reg.when === "string" && whenAst === null) continue;
    const compiled: CompiledPluginKeybinding = { reg, shortcut, whenAst };
    if (reg.capture) {
      captureBindings.push(compiled);
    } else {
      bubbleBindings.push(compiled);
    }
  }

  const disposers: PluginDispose[] = [];
  if (bubbleBindings.length > 0) {
    disposers.push(
      registerCommands(
        {},
        {
          onKeyDown: (event) => runCompiledPluginKeybindings(bubbleBindings, event, context),
        },
      ),
    );
  }
  if (captureBindings.length > 0) {
    disposers.push(
      registerCommands(
        {},
        {
          capture: true,
          onKeyDown: (event) => runCompiledPluginKeybindings(captureBindings, event, context),
        },
      ),
    );
  }

  return () => {
    for (const dispose of disposers) {
      dispose();
    }
  };
}

function EnvironmentPluginObserver({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const plugins = useAtomValue(pluginsListAtom(environmentId));
  const events = useAtomValue(pluginEventsAtom(environmentId));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconciles dynamic ESM plugin modules against the environment's live plugin stream
  useEffect(() => {
    syncEnvironmentPlugins(environmentId, plugins);
  }, [environmentId, plugins]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tears down dynamically loaded plugin instances when the environment disconnects
  useEffect(() => {
    return () => {
      teardownEnvironmentPlugins(environmentId);
    };
  }, [environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- forwards live server-emitted plugin events to imperative plugin subscribers
  useEffect(() => {
    dispatchEnvironmentPluginEvents(environmentId, events, plugins);
  }, [environmentId, events, plugins]);

  return null;
}

export function PluginRuntimeHost({
  activeEnvironmentId,
  activeProjectId,
  activeThreadId,
}: PluginRuntimeHostProps) {
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const router = useRouter({ warn: false });
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const stylesheets = usePluginUiRegistry((state) => state.stylesheets);
  const keybindings = usePluginUiRegistry((state) => state.keybindings);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- installs global __AMBLY_PLUGIN_HOST__ bridge and cleans up adopted stylesheets on unmount
  useEffect(() => {
    installAmblyPluginHostBridge();
    return () => {
      clearAdoptedPluginStylesheets();
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- connects host navigation controller to the active TanStack router instance
  useEffect(() => {
    if (!router) return;
    return registerPluginHostControllers({
      navigateRoute: (to) => {
        void router.navigate({ to });
      },
    });
  }, [router]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes active route context to imperative plugin subscribers
  useEffect(() => {
    updateActiveUiContext({ activeEnvironmentId, activeProjectId, activeThreadId });
  }, [activeEnvironmentId, activeProjectId, activeThreadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes project-scoped plugin CSSStyleSheets with document.adoptedStyleSheets
  useEffect(() => {
    const activeSheets = stylesheets.filter((sheet) =>
      isRegistrationActiveForContext(sheet, pluginRecords, activeEnvironmentId, activeProjectId),
    );
    syncAdoptedPluginStylesheets(activeSheets);
  }, [activeEnvironmentId, activeProjectId, pluginRecords, stylesheets]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes project-scoped plugin keybindings with the global shortcut dispatcher
  useEffect(() => {
    const activeBindings = keybindings.filter((binding) =>
      isRegistrationActiveForContext(binding, pluginRecords, activeEnvironmentId, activeProjectId),
    );
    const uiContext: PluginUiContext | null =
      activeEnvironmentId !== null
        ? {
            environmentId: activeEnvironmentId,
            projectId: activeProjectId,
            threadId: activeThreadId,
          }
        : null;
    return installScopedPluginKeybindings(activeBindings, uiContext);
  }, [activeEnvironmentId, activeProjectId, activeThreadId, keybindings, pluginRecords]);

  return (
    <>
      {connectedEnvironmentIds.map((environmentId) => (
        <EnvironmentPluginObserver environmentId={environmentId} key={environmentId} />
      ))}
    </>
  );
}
