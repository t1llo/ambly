import { useAtomValue } from "@effect/atom-react";
import type { MenuAction } from "@react-native-menu/menu";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  resolvePluginEffectiveSettings,
  type BuiltinPluginTemplate,
  type PluginId,
  type PluginRecord,
  type PluginRuntimeStatus,
  type PluginScope,
  type PluginSettingField,
  type PluginSource,
} from "@t3tools/contracts/plugins";
import { resolveEnvironmentMachineKind } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react-native";
import { useState } from "react";
import { Platform, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/cn";
import { useProjects } from "../../state/entities";
import { pluginEnvironment } from "../../state/plugins";
import { useAtomCommand } from "../../state/use-atom-command";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { settingsTargetsForProject } from "./settings-environment-filter.logic";

const STATUS_LABELS: Record<PluginRuntimeStatus, string | Msg> = {
  active: msg({ context: "plugin runtime status" })`Active`,
  inactive: msg({ context: "plugin runtime status" })`Inactive`,
  loading: msg({ context: "plugin runtime status" })`Loading`,
  error: msg({ context: "plugin runtime status" })`Error`,
};

const SOURCE_LABELS: Record<PluginSource["kind"], string | Msg> = {
  builtin: msg({ context: "plugin source badge" })`Built-in`,
  git: msg({ context: "plugin source badge" })`Git`,
  "local-copy": msg({ context: "plugin source badge" })`Local`,
  "local-link": msg({ context: "plugin source badge" })`Linked`,
  "repo-discovered": msg({ context: "plugin source badge" })`Repository`,
};

function commandFailureText(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
  resolve: MessageResolver,
): string {
  const cause = squashAtomCommandFailure(result);
  if (cause instanceof Error) {
    return errorDisplayMessage(cause, resolve) ?? cause.message;
  }
  return fallback;
}

function streamFailureText(
  cause: Cause.Cause<unknown>,
  fallback: string,
  resolve: MessageResolver,
): string {
  const error = Cause.squash(cause);
  if (error instanceof Error) {
    return errorDisplayMessage(error, resolve) ?? error.message;
  }
  return fallback;
}

function defaultProjectsForScopeSwitch(
  plugin: PluginRecord,
  filteredProjectIds: readonly ProjectId[] | null,
): readonly ProjectId[] {
  if (plugin.scope.kind === "projects") return plugin.scope.projectIds;
  if (plugin.source.kind === "repo-discovered") return [plugin.source.projectId];
  if (filteredProjectIds && filteredProjectIds.length > 0) return filteredProjectIds;
  return [];
}

function formatSettingInputValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function readMultiselectValue(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export function SettingsPluginsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { availableTargets, selectedTargets, selectedProjectKey, projectGroups } =
    useSettingsEnvironmentFilter();
  const selectedGroup = projectGroups.find((group) => group.key === selectedProjectKey);
  const visibleEnvironments = settingsTargetsForProject(
    selectedTargets,
    selectedProjectKey === null ? null : selectedGroup,
  );

  return (
    <SettingsScreen title={gt`Plugins`} menus={[environmentMenu]}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {visibleEnvironments.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {availableTargets.length === 0
              ? gt`Connect an environment to view and manage plugins.`
              : gt`No environments match these filters. Change the filter above.`}
          </Text>
        ) : (
          visibleEnvironments.map((environment) => {
            const filteredProjectIds =
              selectedProjectKey === null
                ? null
                : (selectedGroup?.members
                    .filter((member) => member.project.environmentId === environment.environmentId)
                    .map((member) => member.project.id) ?? []);
            return (
              <EnvironmentPluginsSection
                key={environment.environmentId}
                environment={environment}
                filteredProjectIds={filteredProjectIds}
                multipleEnvironments={visibleEnvironments.length > 1}
              />
            );
          })
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

function EnvironmentPluginsSection(props: {
  readonly environment: SettingsTarget;
  readonly filteredProjectIds: readonly ProjectId[] | null;
  readonly multipleEnvironments: boolean;
}) {
  const { environment } = props;
  const { environmentId } = environment;
  const supportsPlugins = environment.serverConfig.environment.capabilities.plugins === true;
  const titleIcon = (
    <EnvironmentMachineSymbol
      kind={resolveEnvironmentMachineKind(environment.serverConfig)}
      size={16}
      tintColorClassName={Platform.OS === "android" ? "accent-primary" : "accent-foreground-muted"}
    />
  );

  if (!supportsPlugins) {
    return (
      <SettingsSection title={environment.label} titleIcon={titleIcon}>
        <Text className="p-4 text-sm text-foreground-muted">
          <T>Update this environment to manage plugins.</T>
        </Text>
      </SettingsSection>
    );
  }

  return (
    <SupportedEnvironmentPlugins
      environment={environment}
      environmentId={environmentId}
      filteredProjectIds={props.filteredProjectIds}
      multipleEnvironments={props.multipleEnvironments}
      titleIcon={titleIcon}
    />
  );
}

function SupportedEnvironmentPlugins(props: {
  readonly environment: SettingsTarget;
  readonly environmentId: EnvironmentId;
  readonly filteredProjectIds: readonly ProjectId[] | null;
  readonly multipleEnvironments: boolean;
  readonly titleIcon: React.ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environment, environmentId, filteredProjectIds, multipleEnvironments, titleIcon } = props;
  const streamResult = useAtomValue(pluginEnvironment.pluginStreamAtom(environmentId));
  const canUpdateConfig = useAtomValue(
    pluginEnvironment.updatePluginConfig.permissionAtom(environmentId),
  );
  const canReload = useAtomValue(pluginEnvironment.reloadPlugin.permissionAtom(environmentId));
  const canInstall = useAtomValue(pluginEnvironment.installPlugin.permissionAtom(environmentId));
  const canUninstall = useAtomValue(
    pluginEnvironment.uninstallPlugin.permissionAtom(environmentId),
  );

  const updatePluginConfig = useAtomCommand(pluginEnvironment.updatePluginConfig, {
    label: "update plugin config",
    reportFailure: false,
  });
  const reloadPlugin = useAtomCommand(pluginEnvironment.reloadPlugin, {
    label: "reload plugin",
    reportFailure: false,
  });
  const installPlugin = useAtomCommand(pluginEnvironment.installPlugin, {
    label: "install plugin",
    reportFailure: false,
  });
  const uninstallPlugin = useAtomCommand(pluginEnvironment.uninstallPlugin, {
    label: "uninstall plugin",
    reportFailure: false,
  });

  const allProjects = useProjects();
  const environmentProjects = [...allProjects]
    .filter((project) => project.environmentId === environmentId)
    .sort((left, right) => left.title.localeCompare(right.title));

  const [expandedIds, setExpandedIds] = useState<ReadonlySet<PluginId>>(() => new Set());
  const [busyPlugins, setBusyPlugins] = useState<ReadonlySet<PluginId>>(() => new Set());
  const [reloadingAll, setReloadingAll] = useState(false);
  const [installingBuiltins, setInstallingBuiltins] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const setPluginBusy = (pluginId: PluginId, busy: boolean) => {
    setBusyPlugins((current) => {
      const next = new Set(current);
      if (busy) next.add(pluginId);
      else next.delete(pluginId);
      return next;
    });
  };

  const toggleExpanded = (pluginId: PluginId) => {
    setExpandedIds((current) => {
      const next = new Set(current);
      if (next.has(pluginId)) next.delete(pluginId);
      else next.add(pluginId);
      return next;
    });
  };

  const handleUpdateConfig = async (
    pluginId: PluginId,
    patch: {
      readonly enabled?: boolean;
      readonly trusted?: boolean;
      readonly scope?: PluginScope;
      readonly settings?: Record<string, unknown>;
    },
  ) => {
    if (!canUpdateConfig) return;
    setErrorMessage(null);
    setPluginBusy(pluginId, true);
    const result = await updatePluginConfig({
      environmentId,
      input: { pluginId, ...patch },
    });
    setPluginBusy(pluginId, false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setErrorMessage(commandFailureText(result, gt`Could not update plugin settings.`, messages));
    }
  };

  const handleReload = async (pluginId?: PluginId) => {
    if (!canReload) return;
    setErrorMessage(null);
    if (pluginId === undefined) {
      setReloadingAll(true);
    } else {
      setPluginBusy(pluginId, true);
    }
    const result = await reloadPlugin({
      environmentId,
      input: pluginId === undefined ? {} : { pluginId },
    });
    if (pluginId === undefined) {
      setReloadingAll(false);
    } else {
      setPluginBusy(pluginId, false);
    }
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setErrorMessage(commandFailureText(result, gt`Could not reload plugin.`, messages));
    }
  };

  const handleInstallBuiltin = async (builtin: BuiltinPluginTemplate) => {
    if (!canInstall) return;
    setErrorMessage(null);
    setInstallingBuiltins((current) => {
      const next = new Set(current);
      next.add(builtin.builtinId);
      return next;
    });
    const result = await installPlugin({
      environmentId,
      input: {
        kind: "builtin",
        builtinId: builtin.builtinId,
        enable: true,
      },
    });
    setInstallingBuiltins((current) => {
      const next = new Set(current);
      next.delete(builtin.builtinId);
      return next;
    });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setErrorMessage(commandFailureText(result, gt`Could not install plugin.`, messages));
    }
  };

  const handleUninstall = async (plugin: PluginRecord) => {
    if (!canUninstall) return;
    setErrorMessage(null);
    setPluginBusy(plugin.id, true);
    const result = await uninstallPlugin({
      environmentId,
      input: { pluginId: plugin.id },
    });
    setPluginBusy(plugin.id, false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setErrorMessage(commandFailureText(result, gt`Could not uninstall plugin.`, messages));
    }
  };

  const snapshot = AsyncResult.isSuccess(streamResult) ? streamResult.value.snapshot : null;
  const plugins = snapshot
    ? [...snapshot.plugins].sort((left, right) =>
        left.manifest.name.localeCompare(right.manifest.name),
      )
    : [];
  const availableBuiltins = snapshot
    ? [...snapshot.builtins]
        .filter((entry) => !entry.installed)
        .sort((left, right) => left.manifest.name.localeCompare(right.manifest.name))
    : [];

  return (
    <View className="gap-4">
      {errorMessage ? (
        <Notice
          tone="danger"
          icon="exclamationmark.triangle"
          message={errorMessage}
          onDismiss={() => setErrorMessage(null)}
        />
      ) : null}

      <SettingsSection
        title={environment.label}
        titleIcon={titleIcon}
        trailing={
          snapshot !== null && plugins.length > 0 && canReload ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Reload all plugins on ${{ environment: environment.label }}`}
              disabled={reloadingAll}
              onPress={() => void handleReload()}
              hitSlop={8}
              className={cn(
                "flex-row items-center gap-1.5 rounded-full px-2 py-1",
                reloadingAll ? "opacity-45" : "active:opacity-70",
              )}
            >
              {reloadingAll ? (
                <AppActivityIndicator colorClassName="accent-foreground-muted" />
              ) : (
                <SymbolView
                  name="arrow.clockwise"
                  size={13}
                  tintColorClassName="accent-primary-text"
                  type="monochrome"
                />
              )}
              <Text textRole="footnote" className="font-t3-medium text-primary-text">
                <T>Reload all</T>
              </Text>
            </Pressable>
          ) : null
        }
      >
        {AsyncResult.isFailure(streamResult) ? (
          <View className="p-4">
            <Text selectable className="text-sm text-danger-foreground">
              {streamFailureText(streamResult.cause, gt`Could not load plugins.`, messages)}
            </Text>
          </View>
        ) : snapshot === null ? (
          <View className="flex-row items-center gap-3 p-4">
            <AppActivityIndicator colorClassName="accent-foreground-muted" />
            <Text className="text-base text-foreground-muted">
              <T>Loading plugins…</T>
            </Text>
          </View>
        ) : plugins.length === 0 ? (
          <View className="gap-1 p-4">
            <Text textRole="body" className="text-foreground">
              <T>No plugins installed</T>
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {availableBuiltins.length > 0
                ? gt`Install a built-in plugin below or add a plugin to a repository.`
                : gt`Add a plugin to this environment or a project repository to see it here.`}
            </Text>
          </View>
        ) : (
          plugins.map((plugin, index) => (
            <PluginCardRow
              key={plugin.id}
              plugin={plugin}
              separated={index > 0}
              expanded={expandedIds.has(plugin.id)}
              busy={busyPlugins.has(plugin.id) || reloadingAll}
              projects={environmentProjects}
              filteredProjectIds={filteredProjectIds}
              canUpdateConfig={canUpdateConfig}
              canReload={canReload}
              canUninstall={canUninstall}
              onToggleExpand={() => toggleExpanded(plugin.id)}
              onUpdateConfig={(patch) => void handleUpdateConfig(plugin.id, patch)}
              onReload={() => void handleReload(plugin.id)}
              onUninstall={() => void handleUninstall(plugin)}
            />
          ))
        )}
      </SettingsSection>

      {availableBuiltins.length > 0 ? (
        <SettingsSection
          title={
            multipleEnvironments
              ? gt`Available built-ins · ${{ environment: environment.label }}`
              : gt`Available built-ins`
          }
          footer={
            canInstall
              ? undefined
              : gt`This session does not have permission to install plugins on this environment.`
          }
        >
          {availableBuiltins.map((builtin, index) => {
            const installing = installingBuiltins.has(builtin.builtinId);
            return (
              <View
                key={builtin.builtinId}
                className={cn(
                  "flex-row items-center gap-3 bg-grouped-card px-4 py-3.5",
                  index > 0 && "border-t border-border-subtle",
                )}
              >
                <View className="min-w-0 flex-1 gap-1">
                  <View className="flex-row flex-wrap items-center gap-2">
                    <Text textRole="body" className="font-t3-medium text-foreground">
                      {builtin.manifest.name}
                    </Text>
                    <Text className="font-mono text-xs text-foreground-muted">
                      {gt`v${{ version: builtin.manifest.version }}`}
                    </Text>
                  </View>
                  {builtin.manifest.description ? (
                    <Text textRole="footnote" className="text-foreground-muted">
                      {builtin.manifest.description}
                    </Text>
                  ) : null}
                </View>
                <Button
                  label={gt({ context: "verb, install a built-in plugin" })`Install`}
                  icon="plus"
                  tone="primary"
                  size="compact"
                  loading={installing}
                  disabled={!canInstall || installing}
                  onPress={() => void handleInstallBuiltin(builtin)}
                />
              </View>
            );
          })}
        </SettingsSection>
      ) : null}
    </View>
  );
}

function PluginCardRow(props: {
  readonly plugin: PluginRecord;
  readonly separated: boolean;
  readonly expanded: boolean;
  readonly busy: boolean;
  readonly projects: readonly EnvironmentProject[];
  readonly filteredProjectIds: readonly ProjectId[] | null;
  readonly canUpdateConfig: boolean;
  readonly canReload: boolean;
  readonly canUninstall: boolean;
  readonly onToggleExpand: () => void;
  readonly onUpdateConfig: (patch: {
    readonly enabled?: boolean;
    readonly trusted?: boolean;
    readonly scope?: PluginScope;
    readonly settings?: Record<string, unknown>;
  }) => void;
  readonly onReload: () => void;
  readonly onUninstall: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { plugin, projects, busy, canUpdateConfig } = props;
  const effectiveSettings = resolvePluginEffectiveSettings(plugin);
  const schemaFields = plugin.manifest.settingsSchema ?? [];
  const scopeCount = plugin.scope.kind === "projects" ? plugin.scope.projectIds.length : 0;
  const scopeLabel =
    plugin.scope.kind === "global"
      ? gt({ context: "plugin scope badge" })`Global`
      : gt`${plural(
          { count: scopeCount },
          {
            one: part`${{ count: scopeCount }} project`,
            other: part`${{ count: scopeCount }} projects`,
          },
        )}`;

  const handleToggleEnabled = (nextEnabled: boolean) => {
    if (nextEnabled && !plugin.trusted) {
      Dialog.confirm({
        title: gt`Trust and enable ${{ name: plugin.manifest.name }}?`,
        message: gt`This plugin was discovered in a repository and will execute code on this environment once trusted.`,
        confirmText: gt`Trust & enable`,
        onConfirm: () => props.onUpdateConfig({ enabled: true, trusted: true }),
      });
      return;
    }
    props.onUpdateConfig({ enabled: nextEnabled });
  };

  const handleSwitchScope = (kind: PluginScope["kind"]) => {
    if (kind === plugin.scope.kind) return;
    if (kind === "global") {
      props.onUpdateConfig({ scope: { kind: "global" } });
      return;
    }
    const projectIds = defaultProjectsForScopeSwitch(plugin, props.filteredProjectIds);
    props.onUpdateConfig({ scope: { kind: "projects", projectIds: [...projectIds] } });
  };

  const handleToggleProjectScope = (projectId: ProjectId) => {
    if (plugin.scope.kind !== "projects") return;
    const exists = plugin.scope.projectIds.includes(projectId);
    const nextProjectIds = exists
      ? plugin.scope.projectIds.filter((id) => id !== projectId)
      : [...plugin.scope.projectIds, projectId];
    props.onUpdateConfig({ scope: { kind: "projects", projectIds: nextProjectIds } });
  };

  const handleSettingChange = (key: string, value: unknown) => {
    const nextSettings: Record<string, unknown> = { ...plugin.settings };
    if (value === undefined) {
      delete nextSettings[key];
    } else {
      nextSettings[key] = value;
    }
    props.onUpdateConfig({ settings: nextSettings });
  };

  const visibleProjects = projects.filter(
    (project) =>
      project.archivedAt == null ||
      (plugin.scope.kind === "projects" && plugin.scope.projectIds.includes(project.id)),
  );

  return (
    <View
      className={cn(
        "gap-3 bg-grouped-card px-4 py-3.5",
        props.separated && "border-t border-border-subtle",
      )}
    >
      <View className="flex-row items-start gap-3">
        <View className="min-w-0 flex-1 gap-1">
          <View className="flex-row flex-wrap items-center gap-2">
            <Text textRole="body" className="font-t3-bold text-foreground">
              {plugin.manifest.name}
            </Text>
            <Text className="font-mono text-xs text-foreground-muted">
              {gt`v${{ version: plugin.manifest.version }}`}
            </Text>
          </View>
          {plugin.manifest.description ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {plugin.manifest.description}
            </Text>
          ) : null}
        </View>
        <ThemedSwitch
          accessibilityLabel={gt`Enable ${{ name: plugin.manifest.name }}`}
          value={plugin.enabled}
          disabled={!canUpdateConfig || busy}
          onValueChange={handleToggleEnabled}
        />
      </View>

      <View className="flex-row flex-wrap items-center gap-1.5">
        <PluginStatusPill status={plugin.status} label={messages(STATUS_LABELS[plugin.status])} />
        <View className="flex-row items-center gap-1 rounded-full bg-subtle px-2.5 py-1">
          <SymbolView
            name={plugin.scope.kind === "global" ? "globe" : "folder"}
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
          <Text textRole="caption" className="font-t3-medium text-foreground-muted">
            {scopeLabel}
          </Text>
        </View>
        <View className="rounded-full bg-subtle px-2.5 py-1">
          <Text textRole="caption" className="text-foreground-muted">
            {messages(SOURCE_LABELS[plugin.source.kind])}
          </Text>
        </View>
        {!plugin.trusted ? (
          <View className="rounded-full bg-warning px-2.5 py-1">
            <Text textRole="caption" className="font-t3-medium text-warning-foreground">
              <T>Untrusted</T>
            </Text>
          </View>
        ) : null}
      </View>

      {plugin.error ? (
        <View className="rounded-xl border border-danger-border bg-danger px-3 py-2">
          <Text selectable textRole="caption" className="text-danger-foreground">
            {plugin.error}
          </Text>
        </View>
      ) : null}

      {plugin.registeredMcpTools.length > 0 || plugin.registeredPushGates.length > 0 ? (
        <View className="gap-1 rounded-xl bg-subtle px-3 py-2">
          {plugin.registeredMcpTools.length > 0 ? (
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                MCP tools (<Var>{plugin.registeredMcpTools.length}</Var>):{" "}
                <Var>{plugin.registeredMcpTools.join(", ")}</Var>
              </T>
            </Text>
          ) : null}
          {plugin.registeredPushGates.length > 0 ? (
            <Text textRole="caption" className="text-foreground-muted">
              <T>
                Push gates (<Var>{plugin.registeredPushGates.length}</Var>):{" "}
                <Var>{plugin.registeredPushGates.join(", ")}</Var>
              </T>
            </Text>
          ) : null}
        </View>
      ) : null}

      <View className="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: props.expanded }}
          accessibilityLabel={
            props.expanded
              ? gt`Hide configuration for ${{ name: plugin.manifest.name }}`
              : gt`Configure ${{ name: plugin.manifest.name }}`
          }
          onPress={props.onToggleExpand}
          className="flex-row items-center gap-1.5 rounded-full bg-subtle px-3 py-1.5 active:opacity-70"
        >
          <SymbolView
            name="slider.horizontal.3"
            size={13}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {props.expanded ? <T>Hide details</T> : <T>Scope & settings</T>}
          </Text>
          <SymbolView
            name={props.expanded ? "chevron.up" : "chevron.down"}
            size={12}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>

        <View className="flex-row items-center gap-2">
          {props.canReload ? (
            <Button
              label={gt({ context: "verb, reload a plugin" })`Reload`}
              icon="arrow.clockwise"
              tone="secondary"
              size="compact"
              loading={busy}
              disabled={busy}
              onPress={props.onReload}
            />
          ) : null}
        </View>
      </View>

      {props.expanded ? (
        <View className="gap-4 border-t border-border-subtle pt-3">
          {!plugin.trusted && plugin.enabled ? (
            <View className="flex-row items-center justify-between gap-3 rounded-xl bg-warning px-3 py-2.5">
              <Text textRole="caption" className="min-w-0 flex-1 text-warning-foreground">
                <T>Trust this repository plugin to allow it to run.</T>
              </Text>
              <Button
                label={gt`Trust`}
                tone="primary"
                size="compact"
                disabled={!canUpdateConfig || busy}
                onPress={() => props.onUpdateConfig({ trusted: true })}
              />
            </View>
          ) : null}

          <View className="gap-2">
            <Text textRole="footnote" className="font-t3-medium text-foreground">
              <T>Scope</T>
            </Text>
            <View className="flex-row flex-wrap gap-2">
              <Chip
                label={gt({ context: "plugin scope option" })`Global`}
                icon="globe"
                selected={plugin.scope.kind === "global"}
                disabled={!canUpdateConfig || busy}
                onPress={() => handleSwitchScope("global")}
              />
              <Chip
                label={gt({ context: "plugin scope option" })`Selected projects`}
                icon="folder"
                selected={plugin.scope.kind === "projects"}
                disabled={!canUpdateConfig || busy}
                onPress={() => handleSwitchScope("projects")}
              />
            </View>

            {plugin.scope.kind === "projects" ? (
              <View className="gap-1.5 pt-1">
                {visibleProjects.length === 0 ? (
                  <Text textRole="footnote" className="text-foreground-muted">
                    <T>No projects are available on this environment.</T>
                  </Text>
                ) : (
                  <>
                    {plugin.scope.projectIds.length === 0 ? (
                      <Text textRole="caption" className="text-foreground-muted">
                        <T>Choose one or more projects where this plugin should run.</T>
                      </Text>
                    ) : null}
                    <View className="overflow-hidden rounded-xl border border-border-subtle bg-card">
                      {visibleProjects.map((project, projectIndex) => {
                        const checked =
                          plugin.scope.kind === "projects" &&
                          plugin.scope.projectIds.includes(project.id);
                        return (
                          <Pressable
                            key={project.id}
                            accessibilityRole="checkbox"
                            accessibilityLabel={project.title}
                            accessibilityState={{
                              checked,
                              disabled: !canUpdateConfig || busy,
                            }}
                            disabled={!canUpdateConfig || busy}
                            onPress={() => handleToggleProjectScope(project.id)}
                            className={cn(
                              "min-h-11 flex-row items-center gap-3 px-3.5 py-2.5",
                              projectIndex > 0 && "border-t border-border-subtle",
                              !canUpdateConfig || busy ? "opacity-45" : "active:bg-subtle",
                            )}
                          >
                            <SymbolView
                              name="folder"
                              size={16}
                              tintColorClassName="accent-icon-muted"
                              type="monochrome"
                            />
                            <Text
                              textRole="footnote"
                              className="min-w-0 flex-1 font-t3-medium text-foreground"
                              numberOfLines={1}
                            >
                              {project.title}
                            </Text>
                            {checked ? (
                              <SymbolView
                                name="checkmark"
                                size={15}
                                tintColorClassName="accent-primary-text"
                                type="monochrome"
                                weight="semibold"
                              />
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </View>
                  </>
                )}
              </View>
            ) : null}
          </View>

          {schemaFields.length > 0 ? (
            <View className="gap-3">
              <Text textRole="footnote" className="font-t3-medium text-foreground">
                <T>Settings</T>
              </Text>
              <View className="gap-3">
                {schemaFields.map((field) => (
                  <PluginSettingFieldControl
                    key={field.key}
                    field={field}
                    value={effectiveSettings[field.key]}
                    disabled={!canUpdateConfig || busy}
                    onCommit={(nextValue) => handleSettingChange(field.key, nextValue)}
                  />
                ))}
              </View>
            </View>
          ) : null}

          {!canUpdateConfig ? (
            <Text textRole="caption" className="text-foreground-muted">
              <T>This session does not have permission to edit plugin settings.</T>
            </Text>
          ) : null}

          {props.canUninstall && plugin.source.kind !== "repo-discovered" ? (
            <View className="flex-row justify-end border-t border-border-subtle pt-3">
              <Button
                label={gt`Uninstall`}
                icon="trash"
                tone="danger"
                size="compact"
                disabled={busy}
                onPress={() =>
                  Dialog.confirm({
                    title: gt`Uninstall ${{ name: plugin.manifest.name }}?`,
                    message: gt`Removes this plugin and its saved plugin data from this environment.`,
                    confirmText: gt`Uninstall`,
                    destructive: true,
                    onConfirm: props.onUninstall,
                  })
                }
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function PluginStatusPill(props: { readonly status: PluginRuntimeStatus; readonly label: string }) {
  const containerClassName =
    props.status === "active"
      ? "bg-adaptive-emerald-500-a12-a16"
      : props.status === "error"
        ? "bg-danger"
        : props.status === "loading"
          ? "bg-adaptive-amber-500-a12-a16"
          : "bg-subtle";
  const textClassName =
    props.status === "active"
      ? "text-adaptive-emerald-700-300"
      : props.status === "error"
        ? "text-danger-foreground"
        : props.status === "loading"
          ? "text-adaptive-amber-700-300"
          : "text-foreground-muted";
  return (
    <View className={cn("rounded-full px-2.5 py-1", containerClassName)}>
      <Text textRole="caption" className={cn("font-t3-medium", textClassName)}>
        {props.label}
      </Text>
    </View>
  );
}

function PluginSettingFieldControl(props: {
  readonly field: PluginSettingField;
  readonly value: unknown;
  readonly disabled: boolean;
  readonly onCommit: (value: unknown) => void;
}) {
  const gt = useGT();
  const { field, value, disabled, onCommit } = props;

  if (field.type === "boolean") {
    return (
      <View className="flex-row items-center justify-between gap-3 rounded-xl bg-card px-3.5 py-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {field.label}
          </Text>
          {field.description ? (
            <Text textRole="caption" className="text-foreground-muted">
              {field.description}
            </Text>
          ) : null}
        </View>
        <ThemedSwitch
          accessibilityLabel={field.label}
          value={Boolean(value)}
          disabled={disabled}
          onValueChange={(nextValue) => onCommit(nextValue)}
        />
      </View>
    );
  }

  if (field.type === "select") {
    const options = field.options ?? [];
    const currentValue = typeof value === "string" ? value : "";
    const selectedOption = options.find((option) => option.value === currentValue);
    const displayValue = selectedOption?.label ?? (currentValue || gt`Choose an option`);
    const actions: MenuAction[] = options.map((option) => ({
      id: option.value,
      title: option.label,
      state: option.value === currentValue ? "on" : "off",
    }));

    return (
      <View className="gap-1.5 rounded-xl bg-card px-3.5 py-3">
        <View className="gap-0.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {field.label}
          </Text>
          {field.description ? (
            <Text textRole="caption" className="text-foreground-muted">
              {field.description}
            </Text>
          ) : null}
        </View>
        {disabled || actions.length === 0 ? (
          <View className="flex-row items-center justify-between rounded-xl border border-border-subtle bg-subtle px-3 py-2.5 opacity-60">
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
              {displayValue}
            </Text>
          </View>
        ) : (
          <Menu
            actions={actions}
            onPressAction={({ nativeEvent }) => {
              if (nativeEvent.event !== currentValue) {
                onCommit(nativeEvent.event);
              }
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`${{ label: field.label }}, ${{ value: displayValue }}`}
              className="flex-row items-center justify-between gap-2 rounded-xl border border-input-border bg-input px-3 py-2.5 active:opacity-70"
            >
              <Text
                textRole="footnote"
                className="min-w-0 flex-1 text-foreground"
                numberOfLines={1}
              >
                {displayValue}
              </Text>
              <SymbolView
                name="chevron.down"
                size={13}
                tintColorClassName="accent-chevron"
                type="monochrome"
              />
            </Pressable>
          </Menu>
        )}
      </View>
    );
  }

  if (field.type === "multiselect") {
    const options = field.options ?? [];
    const selectedValues = readMultiselectValue(value);
    return (
      <View className="gap-2 rounded-xl bg-card px-3.5 py-3">
        <View className="gap-0.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground">
            {field.label}
          </Text>
          {field.description ? (
            <Text textRole="caption" className="text-foreground-muted">
              {field.description}
            </Text>
          ) : null}
        </View>
        <View className="flex-row flex-wrap gap-2">
          {options.map((option) => {
            const selected = selectedValues.includes(option.value);
            return (
              <Chip
                key={option.value}
                label={option.label}
                selected={selected}
                disabled={disabled}
                onPress={() => {
                  const next = selected
                    ? selectedValues.filter((entry) => entry !== option.value)
                    : [...selectedValues, option.value];
                  onCommit(next);
                }}
              />
            );
          })}
        </View>
      </View>
    );
  }

  return (
    <PluginTextSettingField
      field={field}
      savedText={formatSettingInputValue(value)}
      disabled={disabled}
      onCommit={onCommit}
    />
  );
}

function PluginTextSettingField(props: {
  readonly field: PluginSettingField;
  readonly savedText: string;
  readonly disabled: boolean;
  readonly onCommit: (value: unknown) => void;
}) {
  const gt = useGT();
  const { field, savedText, disabled, onCommit } = props;
  const [draft, setDraft] = useState<{ readonly base: string; readonly text: string } | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const currentText = draft !== null && draft.base === savedText ? draft.text : savedText;
  const dirty = draft !== null && draft.base === savedText && draft.text !== savedText;

  const commit = () => {
    if (!dirty || disabled) return;
    if (field.type === "number") {
      const trimmed = currentText.trim();
      if (trimmed.length === 0) {
        setValidationError(null);
        setDraft(null);
        onCommit(undefined);
        return;
      }
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        setValidationError(gt`Enter a valid number.`);
        return;
      }
      setValidationError(null);
      setDraft(null);
      onCommit(parsed);
      return;
    }
    setValidationError(null);
    setDraft(null);
    onCommit(currentText);
  };

  return (
    <View className="gap-2 rounded-xl bg-card px-3.5 py-3">
      <View className="gap-0.5">
        <Text textRole="footnote" className="font-t3-medium text-foreground">
          {field.label}
        </Text>
        {field.description ? (
          <Text textRole="caption" className="text-foreground-muted">
            {field.description}
          </Text>
        ) : null}
      </View>
      <AppTextInput
        accessibilityLabel={field.label}
        value={currentText}
        placeholder={field.placeholder}
        editable={!disabled}
        multiline={field.type === "textarea"}
        keyboardType={field.type === "number" ? "decimal-pad" : "default"}
        autoCapitalize="none"
        autoCorrect={false}
        className={cn(
          "rounded-xl px-3 py-2 text-sm",
          field.type === "textarea" ? "min-h-20" : "min-h-10",
        )}
        onChangeText={(text) => {
          setValidationError(null);
          setDraft({ base: savedText, text });
        }}
        onEndEditing={commit}
      />
      {validationError ? (
        <Text textRole="caption" className="text-danger-foreground">
          {validationError}
        </Text>
      ) : null}
      {dirty ? (
        <View className="flex-row justify-end">
          <Button
            label={gt`Save`}
            tone="primary"
            size="compact"
            disabled={disabled}
            onPress={commit}
          />
        </View>
      ) : null}
    </View>
  );
}
