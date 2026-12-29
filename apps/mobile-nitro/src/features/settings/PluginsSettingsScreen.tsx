import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  resolvePluginEffectiveSettings,
  type BuiltinPluginTemplate,
  type PluginRecord,
  type PluginScope,
  type PluginSettingField,
  type PluginSource,
  type PluginUpdateConfigInput,
} from "@t3tools/contracts/plugins";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural } from "gt-i18n";
import { useState } from "react";
import { Text, TextInput, View } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { pluginEnvironment } from "../../state/plugins.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentProjects } from "../../state/threads.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { Switch } from "../../ui/Switch.tsx";
import { type Theme, useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert } from "../../ui/uikit.ts";
import { ActionRow, ChoiceRow, Note, SettingsPage, TextBlock, ToggleRow } from "./controls.tsx";
import {
  SettingsFilterBar,
  type SettingsTarget,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";

type PluginBusyAction = "toggle" | "scope" | "settings" | "reload" | "update" | "uninstall" | null;

function commandErrorMessage(
  result: AtomCommandResult<unknown, unknown>,
  fallback: string,
): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  return failure instanceof Error
    ? (errorDisplayMessage(failure, mNow) ?? failure.message)
    : fallback;
}

function pluginSourceLabel(source: PluginSource, m: MessageResolver): string {
  switch (source.kind) {
    case "builtin":
      return m(msg("Built-in"));
    case "git":
      return m(msg("Git"));
    case "local-copy":
      return m(msg("Local"));
    case "local-link":
      return m(msg("Linked"));
    case "repo-discovered":
      return m(msg("Repository"));
  }
}

function pluginSourceDetail(source: PluginSource, m: MessageResolver): string | null {
  switch (source.kind) {
    case "git":
      return source.ref
        ? m(msg`Source: ${{ url: source.url }} (${{ ref: source.ref }})`)
        : m(msg`Source: ${{ url: source.url }}`);
    case "local-copy":
    case "local-link":
      return m(msg`Path: ${{ path: source.sourcePath }}`);
    case "repo-discovered":
      return m(msg`Repo path: ${{ path: source.repoPath }}`);
    case "builtin":
      return null;
  }
}

function pluginStatusBadge(
  plugin: PluginRecord,
  theme: Theme,
  m: MessageResolver,
): { readonly label: string; readonly color: string; readonly background: string } {
  if (!plugin.trusted) {
    return {
      label: m(msg("Untrusted")),
      color: theme.warningForeground,
      background: theme.warningBackground,
    };
  }
  switch (plugin.status) {
    case "active":
      return { label: m(msg("Active")), color: theme.done, background: theme.subtle };
    case "loading":
      return { label: m(msg("Loading")), color: theme.working, background: theme.subtle };
    case "error":
      return { label: m(msg("Error")), color: theme.danger, background: theme.dangerBackground };
    case "inactive":
      return { label: m(msg("Inactive")), color: theme.secondary, background: theme.subtle };
  }
}

function selectedProjectsSummary(count: number, m: MessageResolver): string {
  if (count === 0) return m(msg("No projects selected"));
  return m(
    msg`${plural({ count }, { one: part`${{ count }} project`, other: part`${{ count }} projects` })}`,
  );
}

function pluginScopeSummary(scope: PluginScope, m: MessageResolver): string {
  if (scope.kind === "global") return m(msg("Global"));
  return selectedProjectsSummary(scope.projectIds.length, m);
}

function stringArrayValue(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function Subheading(props: { readonly title: string }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 4 }}>
      <Text fontSize={13} fontWeight="medium" color={theme.secondary}>
        {props.title}
      </Text>
    </View>
  );
}

function PluginTextSettingField(props: {
  readonly field: PluginSettingField;
  readonly savedText: string;
  readonly description?: string;
  readonly disabled: boolean;
  readonly isNumber: boolean;
  readonly multiline: boolean;
  readonly onSave: (value: string | number) => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const [draft, setDraft] = useState(props.savedText);
  const [validationError, setValidationError] = useState<string | null>(null);
  const dirty = draft !== props.savedText;

  const commit = () => {
    if (props.disabled) return;
    if (props.isNumber) {
      const trimmed = draft.trim();
      const parsed = Number(trimmed);
      if (trimmed.length === 0 || !Number.isFinite(parsed)) {
        setValidationError(m(msg("Enter a valid number.")));
        return;
      }
      setValidationError(null);
      props.onSave(parsed);
      return;
    }
    setValidationError(null);
    props.onSave(draft);
  };

  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 14 }}>
      <View layout={{ gap: 2 }}>
        <Text
          fontSize={16}
          color={props.disabled ? theme.tertiary : theme.foreground}
          numberOfLines={0}
        >
          {props.field.label}
        </Text>
        {props.description === undefined ? null : (
          <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
            {props.description}
          </Text>
        )}
      </View>
      <View
        layout={{
          paddingLeft: 12,
          paddingRight: 12,
          paddingTop: props.multiline ? 8 : 6,
          paddingBottom: props.multiline ? 8 : 6,
        }}
        style={{ background: theme.inputBackground, cornerRadius: 12 }}
      >
        <TextInput
          defaultValue={props.savedText}
          placeholder={props.field.placeholder ?? ""}
          multiline={props.multiline}
          onTextChanged={(change) => {
            setDraft(change.text);
            if (validationError !== null) setValidationError(null);
          }}
          onBeforeTextChange={(event) => (props.disabled ? event.text : event.proposedText)}
          layout={props.multiline ? { minHeight: 88 } : { minHeight: 36 }}
        />
      </View>
      {validationError === null ? null : (
        <Text fontSize={13} color={theme.danger} numberOfLines={0}>
          {validationError}
        </Text>
      )}
      {dirty ? (
        <View layout={{ alignItems: "flex-end" }}>
          <Button
            label={m(msg("Save"))}
            tone="secondary"
            compact
            disabled={props.disabled}
            onPress={commit}
          />
        </View>
      ) : null}
    </View>
  );
}

function PluginCard(props: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginRecord;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly expanded: boolean;
  readonly onToggleExpand: () => void;
  readonly canUpdateConfig: boolean;
  readonly canReload: boolean;
  readonly canUpdateFromSource: boolean;
  readonly canUninstall: boolean;
  readonly onError: (message: string | null) => void;
}) {
  const { environmentId, plugin, projects } = props;
  const theme = useTheme();
  const m = useMessages();
  const [busyAction, setBusyAction] = useState<PluginBusyAction>(null);
  const [settingsProjectId, setSettingsProjectId] = useState<ProjectId | null>(null);
  const busy = busyAction !== null;

  const badge = pluginStatusBadge(plugin, theme, m);
  const sourceLabel = pluginSourceLabel(plugin.source, m);
  const scopeSummary = pluginScopeSummary(plugin.scope, m);
  const settingsSchema = plugin.manifest.settingsSchema ?? [];
  const hasProjectOverridable =
    projects.length > 0 && settingsSchema.some((field) => field.projectOverridable === true);
  const activeSettingsProject =
    settingsProjectId === null
      ? null
      : (projects.find((project) => project.id === settingsProjectId) ?? null);
  const effectiveSettings = resolvePluginEffectiveSettings(plugin, activeSettingsProject?.id);
  const activeProjectOverrides =
    activeSettingsProject === null ? undefined : plugin.projectSettings[activeSettingsProject.id];
  const hasActiveProjectOverrides =
    activeProjectOverrides !== undefined && Object.keys(activeProjectOverrides).length > 0;
  const selectedProjectIds =
    plugin.scope.kind === "projects" ? new Set(plugin.scope.projectIds) : new Set<ProjectId>();
  const canUpdateSource = plugin.source.kind === "git" || plugin.source.kind === "local-copy";
  const canRemove = plugin.source.kind !== "repo-discovered";

  const runAction = async (
    action: Exclude<PluginBusyAction, null>,
    fallbackError: string,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => {
    if (busy) return;
    setBusyAction(action);
    props.onError(null);
    const result = await command();
    setBusyAction(null);
    const failure = commandErrorMessage(result, fallbackError);
    if (failure !== null) props.onError(failure);
  };

  const updateConfig = (
    action: "toggle" | "scope" | "settings",
    patch: Omit<PluginUpdateConfigInput, "pluginId">,
    fallbackError: string,
  ) =>
    runAction(action, fallbackError, () =>
      runAtomCommand(
        appAtomRegistry,
        pluginEnvironment.updatePluginConfig,
        { environmentId, input: { pluginId: plugin.id, ...patch } },
        { reportFailure: false },
      ),
    );

  const confirmTrustAndEnable = async () => {
    if (!props.canUpdateConfig || busy) return;
    const confirmed = await confirmAlert({
      title: m(msg`Trust and enable ${{ plugin: plugin.manifest.name }}?`),
      message: m(
        msg(
          "This plugin was discovered in a repository and will execute code on this environment once trusted.",
        ),
      ),
      confirmTitle: m(msg("Trust & enable")),
    });
    if (!confirmed) return;
    await updateConfig(
      "toggle",
      { trusted: true, enabled: true },
      mNow(msg("Could not enable plugin.")),
    );
  };

  const handleToggleEnabled = (nextEnabled: boolean) => {
    if (!props.canUpdateConfig || busy) return;
    if (nextEnabled && !plugin.trusted) {
      void confirmTrustAndEnable();
      return;
    }
    void updateConfig("toggle", { enabled: nextEnabled }, mNow(msg("Could not update plugin.")));
  };

  const handleSelectScope = (kind: "global" | "projects") => {
    if (!props.canUpdateConfig || busy || plugin.scope.kind === kind) return;
    const nextScope: PluginScope =
      kind === "global"
        ? { kind: "global" }
        : {
            kind: "projects",
            projectIds: plugin.source.kind === "repo-discovered" ? [plugin.source.projectId] : [],
          };
    void updateConfig("scope", { scope: nextScope }, mNow(msg("Could not update plugin scope.")));
  };

  const handleToggleScopeProject = (projectId: ProjectId) => {
    if (!props.canUpdateConfig || busy || plugin.scope.kind !== "projects") return;
    const nextIds = selectedProjectIds.has(projectId)
      ? plugin.scope.projectIds.filter((id) => id !== projectId)
      : [...plugin.scope.projectIds, projectId];
    void updateConfig(
      "scope",
      { scope: { kind: "projects", projectIds: nextIds } },
      mNow(msg("Could not update plugin scope.")),
    );
  };

  const handleSaveSetting = (key: string, value: unknown) => {
    if (!props.canUpdateConfig || busy) return;
    if (activeSettingsProject !== null) {
      void updateConfig(
        "settings",
        {
          projectId: activeSettingsProject.id,
          projectSettings: {
            ...plugin.projectSettings[activeSettingsProject.id],
            [key]: value,
          },
        },
        mNow(msg("Could not save plugin setting.")),
      );
      return;
    }
    void updateConfig(
      "settings",
      { settings: { ...plugin.settings, [key]: value } },
      mNow(msg("Could not save plugin setting.")),
    );
  };

  const handleResetProjectOverrides = () => {
    if (!props.canUpdateConfig || busy || activeSettingsProject === null) return;
    void updateConfig(
      "settings",
      { projectId: activeSettingsProject.id, projectSettings: {} },
      mNow(msg("Could not reset project overrides.")),
    );
  };

  const handlePickSettingsScope = async () => {
    if (projects.length === 0) return;
    const options = [
      { title: m(msg("Global defaults")), selected: activeSettingsProject === null },
      ...projects.map((project) => ({
        title: project.title,
        selected: activeSettingsProject?.id === project.id,
      })),
    ];
    const index = await chooseOption(m(msg("Settings scope")), options);
    if (index < 0) return;
    if (index === 0) {
      setSettingsProjectId(null);
      return;
    }
    const chosen = projects[index - 1];
    if (chosen !== undefined) setSettingsProjectId(chosen.id);
  };

  const handleSelectOption = async (field: PluginSettingField, currentValue: unknown) => {
    const fieldOptions = field.options ?? [];
    if (fieldOptions.length === 0) return;
    const index = await chooseOption(
      field.label,
      fieldOptions.map((option) => ({
        title: option.label,
        selected: option.value === currentValue,
      })),
    );
    const chosen = index >= 0 ? fieldOptions[index] : undefined;
    if (chosen !== undefined && chosen.value !== currentValue) {
      handleSaveSetting(field.key, chosen.value);
    }
  };

  const handleReload = () => {
    if (!props.canReload || busy) return;
    void runAction("reload", mNow(msg("Could not reload plugin.")), () =>
      runAtomCommand(
        appAtomRegistry,
        pluginEnvironment.reloadPlugin,
        { environmentId, input: { pluginId: plugin.id } },
        { reportFailure: false },
      ),
    );
  };

  const handleUpdateFromSource = () => {
    if (!props.canUpdateFromSource || busy) return;
    void runAction("update", mNow(msg("Could not update plugin.")), () =>
      runAtomCommand(
        appAtomRegistry,
        pluginEnvironment.updatePluginFromSource,
        { environmentId, input: { pluginId: plugin.id } },
        { reportFailure: false },
      ),
    );
  };

  const handleUninstall = async () => {
    if (!props.canUninstall || busy) return;
    const confirmed = await confirmAlert({
      title: m(msg`Uninstall ${{ plugin: plugin.manifest.name }}?`),
      message: m(
        msg("This removes the plugin files and stored plugin data from this environment."),
      ),
      confirmTitle: m(msg("Uninstall")),
      destructive: true,
    });
    if (!confirmed) return;
    await runAction("uninstall", mNow(msg("Could not uninstall plugin.")), () =>
      runAtomCommand(
        appAtomRegistry,
        pluginEnvironment.uninstallPlugin,
        { environmentId, input: { pluginId: plugin.id } },
        { reportFailure: false },
      ),
    );
  };

  const detailLines: Array<string> = [
    m(msg`ID: ${{ id: plugin.id }}`),
    ...(plugin.manifest.author ? [m(msg`Author: ${{ author: plugin.manifest.author }}`)] : []),
    ...(() => {
      const sourceText = pluginSourceDetail(plugin.source, m);
      return sourceText === null ? [] : [sourceText];
    })(),
    ...(plugin.registeredMcpTools.length > 0
      ? [
          m(
            msg`MCP tools: ${{
              count: plugin.registeredMcpTools.length,
            }}`,
          ),
        ]
      : []),
    ...(plugin.registeredPushGates.length > 0
      ? [
          m(
            msg`Push gates: ${{
              count: plugin.registeredPushGates.length,
            }}`,
          ),
        ]
      : []),
  ];

  const renderSettingField = (field: PluginSettingField) => {
    const fieldDisabled =
      !props.canUpdateConfig ||
      busy ||
      (activeSettingsProject !== null && field.projectOverridable !== true);
    const globalOnlyNote =
      activeSettingsProject !== null && field.projectOverridable !== true
        ? m(msg("Global setting. Switch to Global defaults to edit."))
        : field.description;
    const currentValue = effectiveSettings[field.key];

    switch (field.type) {
      case "boolean":
        return (
          <ToggleRow
            key={`setting:${field.key}`}
            title={field.label}
            {...(globalOnlyNote === undefined ? {} : { description: globalOnlyNote })}
            value={typeof currentValue === "boolean" ? currentValue : Boolean(field.default)}
            disabled={fieldDisabled}
            onChange={(value) => handleSaveSetting(field.key, value)}
          />
        );
      case "string":
      case "textarea":
      case "number": {
        const isNumber = field.type === "number";
        const savedText = isNumber
          ? typeof currentValue === "number" && Number.isFinite(currentValue)
            ? String(currentValue)
            : ""
          : typeof currentValue === "string"
            ? currentValue
            : "";
        return (
          <PluginTextSettingField
            key={`setting:${plugin.id}:${activeSettingsProject?.id ?? "global"}:${field.key}:${savedText}`}
            field={field}
            savedText={savedText}
            {...(globalOnlyNote === undefined ? {} : { description: globalOnlyNote })}
            disabled={fieldDisabled}
            isNumber={isNumber}
            multiline={field.type === "textarea"}
            onSave={(value) => handleSaveSetting(field.key, value)}
          />
        );
      }
      case "select": {
        const options = field.options ?? [];
        const selectedOption = options.find((option) => option.value === currentValue);
        const detail =
          selectedOption?.label ??
          (typeof currentValue === "string" && currentValue.length > 0
            ? currentValue
            : m(msg("Not set")));
        return (
          <GroupedRow
            key={`setting:${field.key}`}
            title={field.label}
            {...(globalOnlyNote === undefined ? {} : { subtitle: globalOnlyNote })}
            detail={detail}
            chevron={options.length > 0}
            disabled={fieldDisabled || options.length === 0}
            onPress={() => void handleSelectOption(field, currentValue)}
          />
        );
      }
      case "multiselect": {
        const options = field.options ?? [];
        const selectedValues = new Set(stringArrayValue(currentValue));
        return (
          <View key={`setting:${field.key}`} layout={{ paddingTop: 10, paddingBottom: 6 }}>
            <View layout={{ gap: 2, paddingLeft: 18, paddingRight: 18, paddingBottom: 4 }}>
              <Text
                fontSize={16}
                color={fieldDisabled ? theme.tertiary : theme.foreground}
                numberOfLines={0}
              >
                {field.label}
              </Text>
              {globalOnlyNote === undefined ? null : (
                <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                  {globalOnlyNote}
                </Text>
              )}
            </View>
            {options.length === 0 ? (
              <TextBlock lines={[m(msg("No options available."))]} />
            ) : (
              options.map((option) => {
                const selected = selectedValues.has(option.value);
                return (
                  <ChoiceRow
                    key={option.value}
                    title={option.label}
                    selected={selected}
                    disabled={fieldDisabled}
                    onPress={() => {
                      const next = selected
                        ? [...selectedValues].filter((entry) => entry !== option.value)
                        : [...selectedValues, option.value];
                      handleSaveSetting(field.key, next);
                    }}
                  />
                );
              })
            )}
          </View>
        );
      }
    }
  };

  return (
    <GroupedSection>
      <View
        key="header"
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 18,
          paddingRight: 18,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <Pressable onPress={props.onToggleExpand} layout={{ flex: 1, gap: 4 }}>
          <View
            layout={{
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            <Text fontSize={17} fontWeight="medium" color={theme.foreground} numberOfLines={1}>
              {plugin.manifest.name}
            </Text>
            <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
              {m(msg`v${{ version: plugin.manifest.version }}`)}
            </Text>
            <View
              layout={{
                paddingLeft: 8,
                paddingRight: 8,
                paddingTop: 2,
                paddingBottom: 2,
              }}
              style={{ background: badge.background, cornerRadius: 999 }}
            >
              <Text fontSize={12} fontWeight="medium" color={badge.color} numberOfLines={1}>
                {badge.label}
              </Text>
            </View>
          </View>
          {plugin.manifest.description ? (
            <Text
              fontSize={14}
              color={theme.secondary}
              numberOfLines={props.expanded ? 0 : 2}
              lineHeight={19}
            >
              {plugin.manifest.description}
            </Text>
          ) : null}
          <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text fontSize={13} color={theme.muted} numberOfLines={1} layout={{ flexShrink: 1 }}>
              {m(msg`${{ source: sourceLabel }} · ${{ scope: scopeSummary }}`)}
            </Text>
            <Icon
              name={props.expanded ? "chevron.up" : "chevron.down"}
              size={12}
              color={theme.tertiary}
            />
          </View>
        </Pressable>
        <Switch
          value={plugin.enabled && plugin.trusted}
          disabled={!props.canUpdateConfig || busy}
          accessibilityTitle={plugin.manifest.name}
          onChange={handleToggleEnabled}
        />
      </View>

      {plugin.error !== undefined && plugin.error.trim().length > 0 ? (
        <TextBlock
          key="error"
          title={m(msg("Plugin error"))}
          lines={[plugin.error]}
          tone="danger"
        />
      ) : null}

      {!plugin.trusted ? (
        <TextBlock
          key="untrusted-note"
          title={m(msg("Repository plugin requires trust"))}
          lines={[
            m(
              msg(
                "This plugin was discovered in a repository and stays disabled until you trust it.",
              ),
            ),
          ]}
        />
      ) : null}

      {!plugin.trusted ? (
        <ActionRow
          key="trust-action"
          icon="checkmark.shield"
          title={m(msg("Trust & enable"))}
          busyTitle={m(msg("Enabling…"))}
          busy={busyAction === "toggle"}
          disabled={!props.canUpdateConfig || busy}
          onPress={() => void confirmTrustAndEnable()}
        />
      ) : null}

      {props.expanded ? <TextBlock key="details" lines={detailLines} /> : null}

      {props.expanded ? (
        <View key="scope-section">
          <Subheading title={m(msg("Scope"))} />
          <ChoiceRow
            title={m(msg("Global"))}
            description={m(msg("Active in all projects on this environment."))}
            selected={plugin.scope.kind === "global"}
            disabled={!props.canUpdateConfig || busy}
            onPress={() => handleSelectScope("global")}
          />
          <ChoiceRow
            title={m(msg("Selected projects"))}
            description={
              plugin.scope.kind === "projects"
                ? selectedProjectsSummary(plugin.scope.projectIds.length, m)
                : m(msg("Active only in chosen projects."))
            }
            selected={plugin.scope.kind === "projects"}
            disabled={!props.canUpdateConfig || busy}
            onPress={() => handleSelectScope("projects")}
          />
        </View>
      ) : null}

      {props.expanded && plugin.scope.kind === "projects" ? (
        <View key="scope-projects">
          <Subheading title={m(msg("Projects"))} />
          {projects.length === 0 ? (
            <TextBlock lines={[m(msg("No projects found on this environment."))]} />
          ) : (
            projects.map((project) => (
              <ChoiceRow
                key={project.id}
                title={project.title}
                description={project.workspaceRoot}
                selected={selectedProjectIds.has(project.id)}
                disabled={!props.canUpdateConfig || busy}
                onPress={() => handleToggleScopeProject(project.id)}
              />
            ))
          )}
          {projects.length > 0 && selectedProjectIds.size === 0 ? (
            <TextBlock lines={[m(msg("Select at least one project for this plugin to run."))]} />
          ) : null}
        </View>
      ) : null}

      {props.expanded && settingsSchema.length > 0 ? (
        <View key="settings-header">
          <Subheading title={m(msg("Settings"))} />
          {hasProjectOverridable ? (
            <GroupedRow
              icon={activeSettingsProject === null ? "globe" : "folder"}
              title={m(msg("Settings scope"))}
              detail={
                activeSettingsProject === null
                  ? m(msg("Global defaults"))
                  : activeSettingsProject.title
              }
              chevron
              onPress={() => void handlePickSettingsScope()}
            />
          ) : null}
        </View>
      ) : null}

      {props.expanded ? settingsSchema.map(renderSettingField) : null}

      {props.expanded && hasActiveProjectOverrides ? (
        <ActionRow
          key="reset-project-overrides"
          icon="arrow.uturn.backward"
          title={m(msg("Reset project overrides"))}
          busyTitle={m(msg("Resetting…"))}
          busy={busyAction === "settings"}
          disabled={!props.canUpdateConfig || busy}
          onPress={handleResetProjectOverrides}
        />
      ) : null}

      {props.expanded ? (
        <ActionRow
          key="reload"
          icon="arrow.clockwise"
          title={m(msg("Reload plugin"))}
          busyTitle={m(msg("Reloading…"))}
          busy={busyAction === "reload"}
          disabled={!props.canReload || busy}
          onPress={handleReload}
        />
      ) : null}

      {props.expanded && canUpdateSource ? (
        <ActionRow
          key="update-source"
          icon="tray.and.arrow.down"
          title={m(msg("Update from source"))}
          busyTitle={m(msg("Updating…"))}
          busy={busyAction === "update"}
          disabled={!props.canUpdateFromSource || busy}
          onPress={handleUpdateFromSource}
        />
      ) : null}

      {props.expanded && canRemove ? (
        <GroupedRow
          key="uninstall"
          icon="trash"
          title={m(msg("Uninstall plugin"))}
          tint={theme.danger}
          disabled={!props.canUninstall || busy}
          onPress={() => void handleUninstall()}
        />
      ) : null}
    </GroupedSection>
  );
}

function EnvironmentPluginsView(props: { readonly target: SettingsTarget }) {
  const { environmentId, label } = props.target;
  const theme = useTheme();
  const m = useMessages();
  const streamResult = useAtomValue(pluginEnvironment.pluginStreamAtom(environmentId));
  const streamState = AsyncResult.getOrElse(streamResult, () => null);
  const snapshot = streamState?.snapshot ?? null;

  const canUpdateConfig = useAtomValue(
    pluginEnvironment.updatePluginConfig.permissionAtom(environmentId),
  );
  const canInstall = useAtomValue(pluginEnvironment.installPlugin.permissionAtom(environmentId));
  const canUninstall = useAtomValue(
    pluginEnvironment.uninstallPlugin.permissionAtom(environmentId),
  );
  const canReload = useAtomValue(pluginEnvironment.reloadPlugin.permissionAtom(environmentId));
  const canUpdateFromSource = useAtomValue(
    pluginEnvironment.updatePluginFromSource.permissionAtom(environmentId),
  );

  const allProjects = useAtomValue(environmentProjects.projectsAtom);
  const projects = allProjects
    .filter((project) => project.environmentId === environmentId)
    .toSorted((left, right) => left.title.localeCompare(right.title));

  const [expandedPluginId, setExpandedPluginId] = useState<string | null>(null);
  const [installingBuiltinId, setInstallingBuiltinId] = useState<string | null>(null);
  const [reloadingAll, setReloadingAll] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleInstallBuiltin = async (builtin: BuiltinPluginTemplate) => {
    if (!canInstall || installingBuiltinId !== null) return;
    setInstallingBuiltinId(builtin.builtinId);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      pluginEnvironment.installPlugin,
      {
        environmentId,
        input: { kind: "builtin", builtinId: builtin.builtinId, enable: true },
      },
      { reportFailure: false },
    );
    setInstallingBuiltinId(null);
    const failure = commandErrorMessage(result, mNow(msg("Could not install built-in plugin.")));
    if (failure !== null) setError(failure);
  };

  const handleReloadAll = async () => {
    if (!canReload || reloadingAll) return;
    setReloadingAll(true);
    setError(null);
    const result = await runAtomCommand(
      appAtomRegistry,
      pluginEnvironment.reloadPlugin,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    setReloadingAll(false);
    const failure = commandErrorMessage(result, mNow(msg("Could not reload plugins.")));
    if (failure !== null) setError(failure);
  };

  if (streamResult._tag === "Failure") {
    const loadMessage = Cause.hasInterruptsOnly(streamResult.cause)
      ? m(msg("The connection dropped before plugins loaded."))
      : m(msg("Could not load plugins for this environment."));
    return <Note tone="danger">{loadMessage}</Note>;
  }

  if (snapshot === null) {
    return <Note>{m(msg("Loading plugins…"))}</Note>;
  }

  const installedPlugins = snapshot.plugins
    .filter((plugin) => plugin.source.kind !== "repo-discovered")
    .toSorted((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  const repoPlugins = snapshot.plugins
    .filter((plugin) => plugin.source.kind === "repo-discovered")
    .toSorted((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  const availableBuiltins = snapshot.builtins
    .filter((builtin) => !builtin.installed)
    .toSorted((left, right) => left.manifest.name.localeCompare(right.manifest.name));

  const readOnly = !canUpdateConfig && !canInstall && !canReload;

  return (
    <>
      {readOnly ? (
        <Note>
          {m(
            msg`This connection can view ${{ environment: label }}'s plugins but can't change them.`,
          )}
        </Note>
      ) : null}

      {error === null ? null : <Note tone="danger">{error}</Note>}

      {installedPlugins.length === 0 && repoPlugins.length === 0 ? (
        <GroupedSection title={m(msg("Installed plugins"))}>
          <TextBlock lines={[m(msg("No plugins installed on this environment yet."))]} />
        </GroupedSection>
      ) : null}

      {installedPlugins.length > 0 ? (
        <View layout={{ gap: 10 }}>
          <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: 20 }}>
            {m(msg("Installed plugins"))}
          </Text>
          <View layout={{ gap: 12 }}>
            {installedPlugins.map((plugin) => (
              <PluginCard
                key={plugin.id}
                environmentId={environmentId}
                plugin={plugin}
                projects={projects}
                expanded={expandedPluginId === plugin.id}
                onToggleExpand={() =>
                  setExpandedPluginId((current) => (current === plugin.id ? null : plugin.id))
                }
                canUpdateConfig={canUpdateConfig}
                canReload={canReload}
                canUpdateFromSource={canUpdateFromSource}
                canUninstall={canUninstall}
                onError={setError}
              />
            ))}
          </View>
        </View>
      ) : null}

      {repoPlugins.length > 0 ? (
        <View layout={{ gap: 10 }}>
          <Text fontSize={15} color={theme.secondary} layout={{ paddingLeft: 20 }}>
            {m(msg("Repository plugins"))}
          </Text>
          <View layout={{ gap: 12 }}>
            {repoPlugins.map((plugin) => (
              <PluginCard
                key={plugin.id}
                environmentId={environmentId}
                plugin={plugin}
                projects={projects}
                expanded={expandedPluginId === plugin.id}
                onToggleExpand={() =>
                  setExpandedPluginId((current) => (current === plugin.id ? null : plugin.id))
                }
                canUpdateConfig={canUpdateConfig}
                canReload={canReload}
                canUpdateFromSource={canUpdateFromSource}
                canUninstall={canUninstall}
                onError={setError}
              />
            ))}
          </View>
        </View>
      ) : null}

      {availableBuiltins.length > 0 ? (
        <GroupedSection title={m(msg("Available built-in plugins"))}>
          {availableBuiltins.map((builtin) => (
            <View
              key={builtin.builtinId}
              layout={{
                flexDirection: "row",
                alignItems: "center",
                gap: 12,
                paddingLeft: 18,
                paddingRight: 18,
                paddingTop: 12,
                paddingBottom: 12,
              }}
            >
              <View layout={{ flex: 1, gap: 3 }}>
                <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <Text
                    fontSize={17}
                    fontWeight="medium"
                    color={theme.foreground}
                    numberOfLines={1}
                  >
                    {builtin.manifest.name}
                  </Text>
                  <Text fontSize={13} color={theme.secondary} numberOfLines={1}>
                    {m(msg`v${{ version: builtin.manifest.version }}`)}
                  </Text>
                </View>
                {builtin.manifest.description ? (
                  <Text fontSize={14} color={theme.secondary} numberOfLines={2} lineHeight={19}>
                    {builtin.manifest.description}
                  </Text>
                ) : null}
              </View>
              <Button
                label={
                  installingBuiltinId === builtin.builtinId
                    ? m(msg("Installing…"))
                    : m(msg("Install"))
                }
                tone="secondary"
                compact
                disabled={!canInstall || installingBuiltinId !== null}
                onPress={() => void handleInstallBuiltin(builtin)}
              />
            </View>
          ))}
        </GroupedSection>
      ) : null}

      {canReload ? (
        <GroupedSection title={m(msg("Runtime"))}>
          <ActionRow
            icon="arrow.clockwise"
            title={m(msg("Reload all plugins"))}
            busyTitle={m(msg("Reloading plugins…"))}
            busy={reloadingAll}
            disabled={!canReload || reloadingAll}
            onPress={() => void handleReloadAll()}
          />
        </GroupedSection>
      ) : null}
    </>
  );
}

export function PluginsSettingsScreen() {
  const m = useMessages();
  const { availableTargets, selectedTargets } = useSettingsScopeFilter();
  const [preferredEnvironmentId, setPreferredEnvironmentId] = useState<EnvironmentId | null>(null);

  const allPluginTargets = availableTargets.filter(
    (entry) => entry.serverConfig.environment.capabilities.plugins === true,
  );
  const pluginTargets = selectedTargets.filter(
    (entry) => entry.serverConfig.environment.capabilities.plugins === true,
  );
  const activeTarget =
    (preferredEnvironmentId !== null
      ? pluginTargets.find((entry) => entry.environmentId === preferredEnvironmentId)
      : undefined) ??
    pluginTargets[0] ??
    null;

  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(msg("Plugins"))} projects={false} />
      <SettingsPage>
        {availableTargets.length === 0 ? (
          <Note>{m(msg("Connect an environment to manage plugins."))}</Note>
        ) : allPluginTargets.length === 0 ? (
          <Note>
            {m(
              msg(
                "None of the connected environments support plugins yet. Update the server to manage plugins.",
              ),
            )}
          </Note>
        ) : pluginTargets.length === 0 ? (
          <Note>
            {m(
              msg(
                "The selected environment does not support plugins. Choose another environment from the menu above.",
              ),
            )}
          </Note>
        ) : (
          <>
            {pluginTargets.length > 1 ? (
              <GroupedSection>
                {pluginTargets.map((entry) => (
                  <ChoiceRow
                    key={entry.environmentId}
                    title={entry.label}
                    selected={activeTarget?.environmentId === entry.environmentId}
                    onPress={() => setPreferredEnvironmentId(entry.environmentId)}
                  />
                ))}
              </GroupedSection>
            ) : null}
            {activeTarget === null ? null : (
              <EnvironmentPluginsView key={activeTarget.environmentId} target={activeTarget} />
            )}
          </>
        )}
      </SettingsPage>
    </View>
  );
}
