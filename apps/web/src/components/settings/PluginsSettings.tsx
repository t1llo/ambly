import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  isPluginActiveForProject,
  resolvePluginEffectiveSettings,
  type BuiltinPluginTemplate,
  type PluginCapability,
  type PluginId,
  type PluginInstallInput,
  type PluginLogEntry,
  type PluginLogLevel,
  type PluginRecord,
  type PluginRuntimeStatus,
  type PluginScope,
  type PluginSettingField,
  type PluginSource,
} from "@t3tools/contracts/plugins";
import { useLocation, useNavigate } from "@tanstack/react-router";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, part, plural, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  DownloadIcon,
  FolderGit2Icon,
  InfoIcon,
  PlusIcon,
  PuzzleIcon,
  RefreshCwIcon,
  ScrollTextIcon,
  Settings2Icon,
  ShieldCheckIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { createElement, useContext, useState, type ComponentType, type ReactNode } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { PluginErrorBoundary } from "../../plugins/PluginErrorBoundary";
import { getPluginIcon } from "../../plugins/pluginHostBridge";
import type { PluginSettingsPageProps, PluginSettingsPageReg } from "../../plugins/pluginTypes";
import { pluginRecordKey, usePluginUiRegistry } from "../../plugins/pluginUiRegistry";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import {
  installPluginCommand,
  pluginStreamAtom,
  pluginsLogsQueryAtom,
  reloadPluginCommand,
  uninstallPluginCommand,
  updatePluginConfigCommand,
  updatePluginFromSourceCommand,
  usePluginLogsStream,
  usePluginsList,
  usePluginsSnapshot,
} from "../../state/plugins";
import { useEnvironmentQuery } from "../../state/query";
import { formatShortTimestamp } from "../../timestampFormat";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";
import {
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";

type InstallSourceKind = "local-copy" | "local-link" | "git";
type ScopeMode = "global" | "projects";
type BadgeVariant = "secondary" | "info" | "success" | "warning" | "error" | "outline";

const STATUS_LABELS: Readonly<Record<PluginRuntimeStatus, string | Msg>> = {
  active: msg({ context: "plugin runtime status" })`Active`,
  inactive: msg({ context: "plugin runtime status" })`Inactive`,
  loading: msg({ context: "plugin runtime status" })`Loading`,
  error: msg({ context: "plugin runtime status" })`Error`,
};

const SOURCE_LABELS: Readonly<Record<PluginSource["kind"], string | Msg>> = {
  "local-copy": msg({ context: "plugin source badge" })`Local`,
  "local-link": msg({ context: "plugin source badge" })`Linked`,
  git: msg({ context: "plugin source badge" })`Git`,
  "repo-discovered": msg({ context: "plugin source badge" })`Project repo`,
  builtin: msg({ context: "plugin source badge" })`Built-in`,
};

const LOG_LEVEL_BADGE: Readonly<Record<PluginLogLevel, BadgeVariant>> = {
  debug: "secondary",
  info: "info",
  warn: "warning",
  error: "error",
};

function statusBadgeVariant(status: PluginRuntimeStatus): BadgeVariant {
  switch (status) {
    case "active":
      return "success";
    case "loading":
      return "info";
    case "error":
      return "error";
    case "inactive":
      return "secondary";
  }
}

function formatCommandFailure(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
  resolve: MessageResolver,
): string {
  const error = squashAtomCommandFailure(result);
  if (error instanceof Error) {
    return errorDisplayMessage(error, resolve) ?? error.message;
  }
  return fallback;
}

function formatStreamFailure(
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

function formatLogData(data: unknown): string | null {
  if (data === undefined) return null;
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

function formatSettingDraftValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function readMultiselectValues(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function formatSourceSummary(source: PluginSource): string | null {
  switch (source.kind) {
    case "local-copy":
    case "local-link":
      return source.sourcePath;
    case "git": {
      const refPart = source.ref ? `#${source.ref}` : "";
      const subdirPart = source.subdir ? ` (${source.subdir})` : "";
      return `${source.url}${refPart}${subdirPart}`;
    }
    case "repo-discovered":
      return source.repoPath;
    case "builtin":
      return null;
  }
}

function summarizeBuiltinCapabilities(
  capabilities: ReadonlyArray<PluginCapability> | undefined,
): ReadonlyArray<{ readonly id: string; readonly label: string | Msg }> {
  if (!capabilities || capabilities.length === 0) return [];
  const items: Array<{ readonly id: string; readonly label: string | Msg }> = [];
  const hasServer = capabilities.some((cap) => cap.startsWith("server:"));
  const hasUi = capabilities.some((cap) => cap.startsWith("ui:"));
  if (capabilities.includes("server:git-push-gate")) {
    items.push({ id: "push-gate", label: msg({ context: "plugin capability badge" })`Push Gate` });
  }
  if (capabilities.includes("server:mcp")) {
    items.push({ id: "mcp", label: msg({ context: "plugin capability badge" })`MCP` });
  }
  if (capabilities.includes("server:agent-instructions")) {
    items.push({
      id: "agent-instructions",
      label: msg({ context: "plugin capability badge" })`Agent instructions`,
    });
  }
  if (hasServer && items.length === 0) {
    items.push({ id: "server", label: msg({ context: "plugin capability badge" })`Server` });
  }
  if (hasUi) {
    items.push({ id: "ui", label: msg({ context: "plugin capability badge" })`UI` });
  }
  return items;
}

function mergeAndSortPluginLogs(
  queried: ReadonlyArray<PluginLogEntry>,
  streamed: ReadonlyArray<PluginLogEntry>,
  pluginId: PluginId,
): ReadonlyArray<PluginLogEntry> {
  const byId = new Map<string, PluginLogEntry>();
  for (const entry of queried) {
    if (entry.pluginId === pluginId) byId.set(entry.id, entry);
  }
  for (const entry of streamed) {
    if (entry.pluginId === pluginId) byId.set(entry.id, entry);
  }
  return Array.from(byId.values()).toSorted((left, right) =>
    right.timestamp.localeCompare(left.timestamp),
  );
}

function canUpdatePluginFromSource(source: PluginSource): boolean {
  return source.kind === "git" || source.kind === "local-copy" || source.kind === "builtin";
}

function createPluginSettingsUpdater(
  registry: Parameters<typeof runAtomCommand>[0],
  environmentId: EnvironmentId,
  pluginId: PluginId,
  canUpdateConfig: boolean,
  deniedMessage: string,
): (settings: Record<string, unknown>) => Promise<void> {
  return async (settings: Record<string, unknown>) => {
    if (!canUpdateConfig) {
      throw new Error(deniedMessage);
    }
    const result = await runAtomCommand(
      registry,
      updatePluginConfigCommand,
      { environmentId, input: { pluginId, settings } },
      { reportFailure: false },
    );
    if (result._tag !== "Success") {
      throw squashAtomCommandFailure(result);
    }
  };
}

function PluginIconGlyph({
  name,
  className,
}: {
  readonly name: string | undefined;
  readonly className?: string;
}) {
  const Icon = getPluginIcon(name);
  return createElement(Icon, { "aria-hidden": true, className });
}

function PluginRenderedElement<P extends object>({
  component,
  componentProps,
}: {
  readonly component: ComponentType<P>;
  readonly componentProps: P;
}) {
  return createElement(component, componentProps);
}

function ProjectChecklist({
  projects,
  selectedProjectIds,
  disabled,
  onToggle,
}: {
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly selectedProjectIds: ReadonlyArray<ProjectId>;
  readonly disabled: boolean;
  readonly onToggle: (projectId: ProjectId, checked: boolean) => void;
}) {
  const selectedSet = new Set(selectedProjectIds);
  if (projects.length === 0) {
    return (
      <p className="text-xs text-muted-foreground">
        <T>No projects added on this environment yet.</T>
      </p>
    );
  }

  return (
    <div className="space-y-2">
      {selectedProjectIds.length === 0 ? (
        <Alert size="compact" variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>
            <T>
              No projects selected. Choose at least one project below for this plugin to run there.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="grid gap-1.5 sm:grid-cols-2">
        {projects.map((project) => {
          const checked = selectedSet.has(project.id);
          return (
            <label
              key={project.id}
              className={cn(
                "flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 transition-colors hover:bg-accent/40",
                disabled && "cursor-not-allowed opacity-64",
              )}
            >
              <span className="pt-0.5">
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  onCheckedChange={(nextChecked) => onToggle(project.id, Boolean(nextChecked))}
                />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-medium text-foreground">
                  {project.title}
                </span>
                <span className="block truncate font-mono text-2xs text-muted-foreground">
                  {project.workspaceRoot}
                </span>
              </span>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function PluginDeclarativeFieldRow({
  field,
  effectiveValue,
  isOverridden,
  disabled,
  onSaveValue,
  onResetOverride,
}: {
  readonly field: PluginSettingField;
  readonly effectiveValue: unknown;
  readonly isOverridden?: boolean;
  readonly disabled: boolean;
  readonly onSaveValue: (value: unknown) => Promise<void>;
  readonly onResetOverride?: (() => Promise<void>) | undefined;
}) {
  const gt = useGT();
  const committedText = formatSettingDraftValue(effectiveValue);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const displayedText = draft ?? committedText;
  const isDirty = draft !== null && draft !== committedText;

  const commitText = async () => {
    if (draft === null || draft === committedText || disabled || saving) return;
    let parsedValue: unknown = draft;
    if (field.type === "number") {
      const trimmed = draft.trim();
      if (trimmed.length === 0) {
        parsedValue = field.default ?? 0;
      } else {
        const numeric = Number(trimmed);
        if (Number.isNaN(numeric)) {
          toastManager.add({
            type: "warning",
            title: gt`Invalid number for ${{ label: field.label }}`,
          });
          return;
        }
        parsedValue = numeric;
      }
    }
    setSaving(true);
    await onSaveValue(parsedValue);
    setSaving(false);
    setDraft(null);
  };

  const commitImmediate = async (value: unknown) => {
    if (disabled || saving) return;
    setSaving(true);
    await onSaveValue(value);
    setSaving(false);
  };

  const labelBlock = (
    <div className="min-w-0 flex-1 space-y-0.5">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-xs font-medium text-foreground">{field.label}</span>
        {isOverridden ? (
          <Badge size="sm" variant="info">
            <T>Overridden</T>
          </Badge>
        ) : null}
        {isOverridden && onResetOverride ? (
          <SettingResetButton
            ariaLabel={gt`Reset ${{ label: field.label }} override`}
            tooltip={gt`Reset project override`}
            disabled={disabled || saving}
            onClick={() => void onResetOverride()}
          />
        ) : null}
      </div>
      {field.description ? (
        <p className="text-xs leading-normal text-muted-foreground">{field.description}</p>
      ) : null}
    </div>
  );

  if (field.type === "boolean") {
    const checked = Boolean(effectiveValue);
    return (
      <div className="flex items-center justify-between gap-4 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5">
        {labelBlock}
        <Switch
          size="sm"
          checked={checked}
          disabled={disabled || saving}
          aria-label={field.label}
          onCheckedChange={(nextChecked) => void commitImmediate(Boolean(nextChecked))}
        />
      </div>
    );
  }

  if (field.type === "select") {
    const options = field.options ?? [];
    const currentValue = typeof effectiveValue === "string" ? effectiveValue : "";
    const currentLabel =
      options.find((opt) => opt.value === currentValue)?.label ??
      (currentValue || (field.placeholder ?? gt`Select an option`));
    return (
      <div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
        {labelBlock}
        <div className="w-full shrink-0 sm:w-56">
          <Select
            value={currentValue}
            disabled={disabled || saving}
            onValueChange={(nextValue) => {
              if (typeof nextValue === "string") {
                void commitImmediate(nextValue);
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={field.label}>
              <SelectValue>{currentLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {options.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </div>
    );
  }

  if (field.type === "multiselect") {
    const options = field.options ?? [];
    const selected = new Set(readMultiselectValues(effectiveValue));
    return (
      <div className="space-y-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5">
        {labelBlock}
        {options.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            <T>No options configured.</T>
          </p>
        ) : (
          <div className="flex flex-wrap gap-1.5">
            {options.map((option) => {
              const active = selected.has(option.value);
              return (
                <Button
                  key={option.value}
                  size="xs"
                  variant={active ? "default" : "outline"}
                  disabled={disabled || saving}
                  aria-pressed={active}
                  onClick={() => {
                    const next = new Set(selected);
                    if (active) next.delete(option.value);
                    else next.add(option.value);
                    void commitImmediate(Array.from(next));
                  }}
                >
                  {option.label}
                </Button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (field.type === "textarea") {
    return (
      <div className="space-y-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5">
        {labelBlock}
        <Textarea
          size="sm"
          rows={3}
          value={displayedText}
          placeholder={field.placeholder}
          disabled={disabled || saving}
          aria-label={field.label}
          onChange={(event) => setDraft(event.currentTarget.value)}
        />
        {isDirty ? (
          <div className="flex items-center justify-end gap-2">
            <Button size="xs" variant="ghost" disabled={saving} onClick={() => setDraft(null)}>
              {gt({ context: "cancel button" })`Cancel`}
            </Button>
            <Button
              size="xs"
              variant="default"
              disabled={disabled || saving}
              onClick={() => void commitText()}
            >
              {saving ? <Spinner /> : null}
              {gt({ context: "save button" })`Save`}
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-background/50 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between">
      {labelBlock}
      <div className="flex w-full shrink-0 items-center gap-1.5 sm:w-64">
        <div className="min-w-0 flex-1">
          <Input
            size="sm"
            type={field.type === "number" ? "number" : "text"}
            value={displayedText}
            placeholder={field.placeholder}
            disabled={disabled || saving}
            aria-label={field.label}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                void commitText();
              }
            }}
          />
        </div>
        {isDirty ? (
          <Button
            size="xs"
            variant="default"
            disabled={disabled || saving}
            onClick={() => void commitText()}
          >
            {saving ? <Spinner /> : null}
            {gt({ context: "save button" })`Save`}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function PluginDeclarativeSettingsEditor({
  plugin,
  fields,
  projectId,
  disabled,
  onSaveGlobal,
  onSaveProject,
}: {
  readonly plugin: PluginRecord;
  readonly fields: ReadonlyArray<PluginSettingField>;
  readonly projectId?: ProjectId | null;
  readonly disabled: boolean;
  readonly onSaveGlobal?: (nextSettings: Record<string, unknown>) => Promise<void>;
  readonly onSaveProject?: (nextProjectSettings: Record<string, unknown>) => Promise<void>;
}) {
  const effective = resolvePluginEffectiveSettings(plugin, projectId ?? null);
  const projectOverrides =
    projectId != null && Object.hasOwn(plugin.projectSettings, projectId)
      ? (plugin.projectSettings[projectId] ?? {})
      : {};

  return (
    <div className="space-y-2">
      {fields.map((field) => {
        const isOverridden =
          projectId != null &&
          Object.hasOwn(projectOverrides, field.key) &&
          projectOverrides[field.key] !== undefined;
        const effectiveValue = Object.hasOwn(effective, field.key)
          ? effective[field.key]
          : field.default;
        return (
          <PluginDeclarativeFieldRow
            key={field.key}
            field={field}
            effectiveValue={effectiveValue}
            isOverridden={isOverridden}
            disabled={disabled}
            onSaveValue={async (nextValue) => {
              if (projectId != null && onSaveProject) {
                await onSaveProject({ ...projectOverrides, [field.key]: nextValue });
                return;
              }
              if (onSaveGlobal) {
                await onSaveGlobal({ ...plugin.settings, [field.key]: nextValue });
              }
            }}
            onResetOverride={
              isOverridden && projectId != null && onSaveProject
                ? async () => {
                    const nextOverrides: Record<string, unknown> = {};
                    for (const [key, value] of Object.entries(projectOverrides)) {
                      if (key !== field.key) {
                        nextOverrides[key] = value;
                      }
                    }
                    await onSaveProject(nextOverrides);
                  }
                : undefined
            }
          />
        );
      })}
    </div>
  );
}

function PluginLogsPanel({
  environmentId,
  pluginId,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
}) {
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const logsQuery = useEnvironmentQuery(
    pluginsLogsQueryAtom({ environmentId, input: { pluginId, limit: 100 } }),
    m,
  );
  const streamedLogs = usePluginLogsStream(environmentId);
  const entries = mergeAndSortPluginLogs(logsQuery.data?.entries ?? [], streamedLogs, pluginId);

  return (
    <div className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Plugin logs</T>
          </span>
          <Badge size="sm" variant="secondary">
            {entries.length}
          </Badge>
        </div>
        <Button
          size="xs"
          variant="ghost"
          disabled={logsQuery.isPending}
          onClick={() => logsQuery.refresh()}
        >
          {logsQuery.isPending ? <Spinner /> : <RefreshCwIcon aria-hidden />}
          <T>Refresh</T>
        </Button>
      </div>
      {logsQuery.error ? (
        <Alert size="compact" variant="error">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>{logsQuery.error}</AlertDescription>
        </Alert>
      ) : null}
      {entries.length === 0 ? (
        <p className="py-3 text-center text-xs text-muted-foreground">
          {logsQuery.isPending ? gt`Loading logs...` : gt`No log entries recorded for this plugin.`}
        </p>
      ) : (
        <div className="max-h-60 overflow-hidden rounded-md border border-border/50 bg-background/80">
          <ScrollArea>
            <div className="divide-y divide-border/40 font-mono text-xs">
              {entries.map((entry) => {
                const formattedData = formatLogData(entry.data);
                const formattedTime =
                  formatShortTimestamp(entry.timestamp, timestampFormat) || entry.timestamp;
                return (
                  <div key={entry.id} className="space-y-1 px-2.5 py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="shrink-0 text-2xs text-muted-foreground">
                        {formattedTime}
                      </span>
                      <Badge size="sm" variant={LOG_LEVEL_BADGE[entry.level]}>
                        {entry.level}
                      </Badge>
                      <span className="min-w-0 flex-1 break-words text-foreground">
                        {entry.message}
                      </span>
                    </div>
                    {formattedData !== null ? (
                      <pre className="overflow-x-auto rounded bg-muted/40 p-1.5 text-2xs text-muted-foreground">
                        {formattedData}
                      </pre>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </ScrollArea>
        </div>
      )}
    </div>
  );
}

function PluginInstallPanel({
  environmentId,
  projects,
  defaultProjectId,
  canInstall,
  onInstalled,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly defaultProjectId: ProjectId | null;
  readonly canInstall: boolean;
  readonly onInstalled: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [sourceKind, setSourceKind] = useState<InstallSourceKind>("local-copy");
  const [sourcePath, setSourcePath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [gitSubdir, setGitSubdir] = useState("");
  const [scopeMode, setScopeMode] = useState<ScopeMode>(
    defaultProjectId === null ? "global" : "projects",
  );
  const [selectedProjectIds, setSelectedProjectIds] = useState<ReadonlyArray<ProjectId>>(() =>
    defaultProjectId === null ? [] : [defaultProjectId],
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const canSubmit =
    canInstall &&
    !submitting &&
    (sourceKind === "git" ? gitUrl.trim().length > 0 : sourcePath.trim().length > 0);

  const handleInstall = async () => {
    if (!canSubmit) return;
    setErrorMessage(null);
    const scope: PluginScope =
      scopeMode === "global"
        ? { kind: "global" }
        : { kind: "projects", projectIds: [...selectedProjectIds] };

    let input: PluginInstallInput;
    if (sourceKind === "git") {
      const trimmedRef = gitRef.trim();
      const trimmedSubdir = gitSubdir.trim();
      input = {
        kind: "git",
        url: gitUrl.trim(),
        ...(trimmedRef.length > 0 ? { ref: trimmedRef } : {}),
        ...(trimmedSubdir.length > 0 ? { subdir: trimmedSubdir } : {}),
        enable: true,
        scope,
      };
    } else {
      input = {
        kind: sourceKind,
        sourcePath: sourcePath.trim(),
        enable: true,
        scope,
      };
    }

    setSubmitting(true);
    const result = await runAtomCommand(
      registry,
      installPluginCommand,
      { environmentId, input },
      { reportFailure: false },
    );
    setSubmitting(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Installed ${{ name: result.value.manifest.name }}`,
      });
      setSourcePath("");
      setGitUrl("");
      setGitRef("");
      setGitSubdir("");
      onInstalled();
      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      setErrorMessage(formatCommandFailure(result, gt`Could not install plugin.`, m));
    }
  };

  return (
    <div id="plugins-install" className="space-y-4 px-3 py-4 sm:px-4">
      <div className="space-y-1.5">
        <span className="block text-xs font-medium text-foreground">
          <T>Install source</T>
        </span>
        <ToggleGroup
          value={[sourceKind]}
          onValueChange={(nextValues) => {
            const next = nextValues[0];
            if (next === "local-copy" || next === "local-link" || next === "git") {
              setSourceKind(next);
              setErrorMessage(null);
            }
          }}
        >
          <ToggleGroupItem value="local-copy">
            <T>Local directory (copy)</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="local-link">
            <T>Local directory (link for dev)</T>
          </ToggleGroupItem>
          <ToggleGroupItem value="git">
            <T>Git repository URL</T>
          </ToggleGroupItem>
        </ToggleGroup>
      </div>

      {sourceKind === "git" ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <label className="block text-xs font-medium text-foreground" htmlFor="plugin-git-url">
              <T>Repository URL</T>
            </label>
            <Input
              id="plugin-git-url"
              size="sm"
              font="mono"
              value={gitUrl}
              disabled={!canInstall || submitting}
              placeholder="https://github.com/org/ambly-plugin.git"
              onChange={(event) => setGitUrl(event.currentTarget.value)}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-foreground" htmlFor="plugin-git-ref">
                <T>Branch or ref (optional)</T>
              </label>
              <Input
                id="plugin-git-ref"
                size="sm"
                font="mono"
                value={gitRef}
                disabled={!canInstall || submitting}
                placeholder="main"
                onChange={(event) => setGitRef(event.currentTarget.value)}
              />
            </div>
            <div className="space-y-1">
              <label
                className="block text-xs font-medium text-foreground"
                htmlFor="plugin-git-subdir"
              >
                <T>Subdirectory (optional)</T>
              </label>
              <Input
                id="plugin-git-subdir"
                size="sm"
                font="mono"
                value={gitSubdir}
                disabled={!canInstall || submitting}
                placeholder="plugins/my-plugin"
                onChange={(event) => setGitSubdir(event.currentTarget.value)}
              />
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <label className="block text-xs font-medium text-foreground" htmlFor="plugin-local-path">
            <T>Plugin directory path</T>
          </label>
          <Input
            id="plugin-local-path"
            size="sm"
            font="mono"
            value={sourcePath}
            disabled={!canInstall || submitting}
            placeholder="/path/to/plugin"
            onChange={(event) => setSourcePath(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") void handleInstall();
            }}
          />
          <p className="text-xs text-muted-foreground">
            {sourceKind === "local-link"
              ? gt`Creates a live symlink to this directory so edits reload automatically during development.`
              : gt`Copies the plugin directory into this environment's managed plugin storage.`}
          </p>
        </div>
      )}

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">
            <T>Initial scope</T>
          </span>
          <ToggleGroup
            value={[scopeMode]}
            onValueChange={(nextValues) => {
              const next = nextValues[0];
              if (next === "global" || next === "projects") {
                setScopeMode(next);
              }
            }}
          >
            <ToggleGroupItem value="global">
              {gt({ context: "plugin scope" })`Global`}
            </ToggleGroupItem>
            <ToggleGroupItem value="projects">
              <T>Selected projects</T>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        {scopeMode === "projects" ? (
          <ProjectChecklist
            projects={projects}
            selectedProjectIds={selectedProjectIds}
            disabled={!canInstall || submitting}
            onToggle={(projectId, checked) => {
              setSelectedProjectIds((current) =>
                checked
                  ? current.includes(projectId)
                    ? current
                    : [...current, projectId]
                  : current.filter((id) => id !== projectId),
              );
            }}
          />
        ) : (
          <p className="text-xs text-muted-foreground">
            <T>Runs across every project on this environment.</T>
          </p>
        )}
      </div>

      {errorMessage ? (
        <Alert size="compact" variant="error">
          <TriangleAlertIcon aria-hidden />
          <AlertDescription>{errorMessage}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={submitting} onClick={onClose}>
          {gt({ context: "cancel button" })`Cancel`}
        </Button>
        <Button
          size="sm"
          variant="default"
          disabled={!canSubmit}
          onClick={() => void handleInstall()}
        >
          {submitting ? <Spinner /> : <PlusIcon aria-hidden />}
          {gt({ context: "verb, install plugin" })`Install`}
        </Button>
      </div>
    </div>
  );
}

function BuiltinPluginsStrip({
  environmentId,
  builtins,
  canInstall,
}: {
  readonly environmentId: EnvironmentId;
  readonly builtins: ReadonlyArray<BuiltinPluginTemplate>;
  readonly canInstall: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [installingId, setInstallingId] = useState<string | null>(null);

  if (builtins.length === 0) return null;

  const handleInstallBuiltin = async (builtin: BuiltinPluginTemplate) => {
    if (!canInstall || installingId !== null) return;
    setInstallingId(builtin.builtinId);
    const result = await runAtomCommand(
      registry,
      installPluginCommand,
      {
        environmentId,
        input: { kind: "builtin", builtinId: builtin.builtinId, enable: true },
      },
      { reportFailure: false },
    );
    setInstallingId(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Installed ${{ name: result.value.manifest.name }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not install ${{ name: builtin.manifest.name }}`,
        description: formatCommandFailure(result, gt`An error occurred while installing.`, m),
      });
    }
  };

  return (
    <SettingsSection
      id="plugins-builtins"
      title={gt`Built-in example plugins`}
      description={gt`Bundled plugins you can install in one click to try server hooks, MCP tools, and UI extensions.`}
    >
      <div className="grid gap-3 p-3 sm:grid-cols-2 sm:p-4">
        {builtins.map((builtin) => {
          const capabilities = summarizeBuiltinCapabilities(builtin.manifest.capabilities);
          const isInstalling = installingId === builtin.builtinId;
          return (
            <div
              key={builtin.builtinId}
              className="flex min-w-0 flex-col justify-between gap-3 rounded-lg border border-border/60 bg-background/70 p-3"
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-foreground">
                      <PluginIconGlyph className="size-4" name={builtin.manifest.icon} />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">
                          {builtin.manifest.name}
                        </span>
                        <Badge size="sm" variant="outline">
                          {`v${builtin.manifest.version}`}
                        </Badge>
                      </div>
                      {builtin.manifest.author ? (
                        <span className="block truncate text-2xs text-muted-foreground">
                          {builtin.manifest.author}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  {builtin.installed ? (
                    <Badge size="sm" variant="success">
                      {gt({ context: "plugin installed badge" })`Installed`}
                    </Badge>
                  ) : (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canInstall || installingId !== null}
                      onClick={() => void handleInstallBuiltin(builtin)}
                    >
                      {isInstalling ? <Spinner /> : <PlusIcon aria-hidden />}
                      {gt({ context: "verb, install plugin" })`Install`}
                    </Button>
                  )}
                </div>
                {builtin.manifest.description ? (
                  <p className="text-xs leading-normal text-muted-foreground">
                    {builtin.manifest.description}
                  </p>
                ) : null}
              </div>
              {capabilities.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1">
                  {capabilities.map((cap) => (
                    <Badge key={`${builtin.builtinId}:${cap.id}`} size="sm" variant="secondary">
                      {m(cap.label)}
                    </Badge>
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </SettingsSection>
  );
}

function PluginCard({
  environmentId,
  plugin,
  projects,
  scopedProjectId,
  clientError,
  settingsPages,
  canUpdateConfig,
  canReload,
  canUpdateFromSource,
  canUninstall,
  defaultSettingsOpen = false,
}: {
  readonly environmentId: EnvironmentId;
  readonly plugin: PluginRecord;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly scopedProjectId: ProjectId | null;
  readonly clientError: string | undefined;
  readonly settingsPages: ReadonlyArray<PluginSettingsPageReg>;
  readonly canUpdateConfig: boolean;
  readonly canReload: boolean;
  readonly canUpdateFromSource: boolean;
  readonly canUninstall: boolean;
  readonly defaultSettingsOpen?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(defaultSettingsOpen);
  const [logsOpen, setLogsOpen] = useState(false);
  const [confirmingUninstall, setConfirmingUninstall] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);

  const schemaFields = plugin.manifest.settingsSchema ?? [];
  const sourceSummary = formatSourceSummary(plugin.source);
  const repoSourceProjectId =
    plugin.source.kind === "repo-discovered" ? plugin.source.projectId : null;
  const repoProject =
    repoSourceProjectId !== null
      ? projects.find((project) => project.id === repoSourceProjectId)
      : undefined;
  const isUntrustedRepo = plugin.source.kind === "repo-discovered" && !plugin.trusted;
  const isBusy = busyAction !== null;

  const updateConfig = async (
    actionKey: string,
    patch: {
      readonly enabled?: boolean;
      readonly trusted?: boolean;
      readonly scope?: PluginScope;
      readonly settings?: Record<string, unknown>;
    },
    successTitle?: string,
  ) => {
    if (!canUpdateConfig || isBusy) return;
    setInlineError(null);
    setBusyAction(actionKey);
    const result = await runAtomCommand(
      registry,
      updatePluginConfigCommand,
      { environmentId, input: { pluginId: plugin.id, ...patch } },
      { reportFailure: false },
    );
    setBusyAction(null);
    if (result._tag === "Success") {
      if (successTitle) {
        toastManager.add({ type: "success", title: successTitle });
      }
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setInlineError(formatCommandFailure(result, gt`Could not update plugin configuration.`, m));
    }
  };

  const handleTrustAndEnable = async () => {
    const scope: PluginScope | undefined =
      plugin.source.kind === "repo-discovered" &&
      plugin.scope.kind === "projects" &&
      plugin.scope.projectIds.length === 0
        ? { kind: "projects", projectIds: [plugin.source.projectId] }
        : undefined;
    await updateConfig(
      "trust",
      { trusted: true, enabled: true, ...(scope !== undefined ? { scope } : {}) },
      gt`Trusted and enabled ${{ name: plugin.manifest.name }}`,
    );
  };

  const handleScopeModeChange = async (mode: ScopeMode) => {
    if (mode === plugin.scope.kind) return;
    if (mode === "global") {
      await updateConfig("scope", { scope: { kind: "global" } });
      return;
    }
    const defaultIds: ReadonlyArray<ProjectId> =
      plugin.source.kind === "repo-discovered"
        ? [plugin.source.projectId]
        : scopedProjectId !== null
          ? [scopedProjectId]
          : [];
    await updateConfig("scope", { scope: { kind: "projects", projectIds: [...defaultIds] } });
  };

  const handleToggleProjectScope = async (projectId: ProjectId, checked: boolean) => {
    const currentIds = plugin.scope.kind === "projects" ? plugin.scope.projectIds : [];
    const nextIds = checked
      ? currentIds.includes(projectId)
        ? currentIds
        : [...currentIds, projectId]
      : currentIds.filter((id) => id !== projectId);
    await updateConfig("scope", { scope: { kind: "projects", projectIds: [...nextIds] } });
  };

  const handleReload = async () => {
    if (!canReload || isBusy) return;
    setInlineError(null);
    setBusyAction("reload");
    const result = await runAtomCommand(
      registry,
      reloadPluginCommand,
      { environmentId, input: { pluginId: plugin.id } },
      { reportFailure: false },
    );
    setBusyAction(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Reloaded ${{ name: plugin.manifest.name }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setInlineError(formatCommandFailure(result, gt`Could not reload plugin.`, m));
    }
  };

  const handleUpdateFromSource = async () => {
    if (!canUpdateFromSource || isBusy) return;
    setInlineError(null);
    setBusyAction("update");
    const result = await runAtomCommand(
      registry,
      updatePluginFromSourceCommand,
      { environmentId, input: { pluginId: plugin.id } },
      { reportFailure: false },
    );
    setBusyAction(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Updated ${{ name: result.value.manifest.name }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setInlineError(formatCommandFailure(result, gt`Could not update plugin from source.`, m));
    }
  };

  const handleUninstall = async () => {
    if (!canUninstall || isBusy || plugin.source.kind === "repo-discovered") return;
    setInlineError(null);
    setBusyAction("uninstall");
    const result = await runAtomCommand(
      registry,
      uninstallPluginCommand,
      { environmentId, input: { pluginId: plugin.id } },
      { reportFailure: false },
    );
    setBusyAction(null);
    setConfirmingUninstall(false);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Uninstalled ${{ name: plugin.manifest.name }}`,
      });
    } else if (!isAtomCommandInterrupted(result)) {
      setInlineError(formatCommandFailure(result, gt`Could not uninstall plugin.`, m));
    }
  };

  return (
    <div className="space-y-3.5 px-3 py-4 sm:px-4" data-plugin-id={plugin.id}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="flex min-w-0 items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-muted/40 text-foreground">
            <PluginIconGlyph className="size-4.5" name={plugin.manifest.icon} />
          </span>
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="text-sm font-medium text-foreground">{plugin.manifest.name}</h3>
              <Badge size="sm" variant="outline">
                {`v${plugin.manifest.version}`}
              </Badge>
              <Badge size="sm" variant={statusBadgeVariant(plugin.status)}>
                {m(STATUS_LABELS[plugin.status])}
              </Badge>
              <Badge size="sm" variant="secondary">
                {m(SOURCE_LABELS[plugin.source.kind])}
              </Badge>
            </div>
            {plugin.manifest.author ? (
              <p className="text-xs text-muted-foreground">
                <T>
                  By <Var>{plugin.manifest.author}</Var>
                </T>
              </p>
            ) : null}
            {plugin.manifest.description ? (
              <p className="text-xs leading-normal text-muted-foreground">
                {plugin.manifest.description}
              </p>
            ) : null}
            {repoProject ? (
              <p className="flex items-center gap-1 text-xs text-muted-foreground">
                <FolderGit2Icon aria-hidden className="size-3.5 shrink-0" />
                <T>
                  Recommended by <Var>{repoProject.title}</Var>
                </T>
              </p>
            ) : null}
            {sourceSummary ? (
              <p className="truncate font-mono text-2xs text-muted-foreground">{sourceSummary}</p>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 self-end sm:self-start">
          {isUntrustedRepo ? (
            <Button
              size="xs"
              variant="default"
              disabled={!canUpdateConfig || isBusy}
              onClick={() => void handleTrustAndEnable()}
            >
              {busyAction === "trust" ? <Spinner /> : <ShieldCheckIcon aria-hidden />}
              <T>Trust &amp; enable</T>
            </Button>
          ) : null}
          <SharedTooltipTrigger
            label={
              isUntrustedRepo
                ? gt`Trust this project plugin before enabling it.`
                : !canUpdateConfig
                  ? gt`This connection lacks permission to change plugin settings.`
                  : plugin.enabled
                    ? gt`Disable plugin`
                    : gt`Enable plugin`
            }
            render={<span className="inline-flex" />}
          >
            <Switch
              checked={plugin.enabled}
              disabled={!canUpdateConfig || isBusy || isUntrustedRepo}
              aria-label={gt`Toggle ${{ name: plugin.manifest.name }}`}
              onCheckedChange={(checked) =>
                void updateConfig("toggle", { enabled: Boolean(checked) })
              }
            />
          </SharedTooltipTrigger>
        </div>
      </div>

      {isUntrustedRepo ? (
        <Alert size="compact" variant="warning">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            <T>Recommended by project repository</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              This plugin was discovered inside a repository. Review its source before trusting and
              running its server or UI code.
            </T>
          </AlertDescription>
        </Alert>
      ) : null}

      {plugin.error || clientError || inlineError ? (
        <Alert size="compact" variant="error">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            <T>Plugin error</T>
          </AlertTitle>
          <AlertDescription>
            {plugin.error ? <span className="break-words text-xs">{plugin.error}</span> : null}
            {clientError ? (
              <span className="break-words text-xs">
                <T>
                  UI bundle error: <Var>{clientError}</Var>
                </T>
              </span>
            ) : null}
            {inlineError ? <span className="break-words text-xs">{inlineError}</span> : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {plugin.hasServer ? (
          <Badge size="sm" variant="secondary">
            {gt({ context: "plugin capability badge" })`Server`}
          </Badge>
        ) : null}
        {plugin.hasClient ? (
          <Badge size="sm" variant="secondary">
            {gt({ context: "plugin capability badge" })`UI`}
          </Badge>
        ) : null}
        {plugin.registeredMcpTools.length > 0 ? (
          <SharedTooltipTrigger
            label={plugin.registeredMcpTools.join(", ")}
            render={
              <Badge size="sm" variant="info">
                {gt`${plural(
                  { count: plugin.registeredMcpTools.length },
                  {
                    one: part`${{ count: plugin.registeredMcpTools.length }} MCP tool`,
                    other: part`${{ count: plugin.registeredMcpTools.length }} MCP tools`,
                  },
                )}`}
              </Badge>
            }
          />
        ) : null}
        {plugin.registeredPushGates.length > 0 ? (
          <SharedTooltipTrigger
            label={plugin.registeredPushGates.join(", ")}
            render={
              <Badge size="sm" variant="info">
                {gt`${plural(
                  { count: plugin.registeredPushGates.length },
                  {
                    one: part`${{ count: plugin.registeredPushGates.length }} Push Gate`,
                    other: part`${{ count: plugin.registeredPushGates.length }} Push Gates`,
                  },
                )}`}
              </Badge>
            }
          />
        ) : null}
      </div>

      <div className="space-y-2.5 rounded-lg border border-border/50 bg-muted/20 p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="space-y-0.5">
            <span className="text-xs font-medium text-foreground">
              {gt({ context: "plugin scope heading" })`Scope`}
            </span>
            <p className="text-2xs text-muted-foreground">
              {plugin.scope.kind === "global"
                ? gt`Active in all projects on this environment.`
                : gt`${plural(
                    { count: plugin.scope.projectIds.length },
                    {
                      "=0": "Active in no projects yet.",
                      one: part`Active in ${{ count: plugin.scope.projectIds.length }} project.`,
                      other: part`Active in ${{ count: plugin.scope.projectIds.length }} projects.`,
                    },
                  )}`}
            </p>
          </div>
          <ToggleGroup
            value={[plugin.scope.kind]}
            onValueChange={(nextValues) => {
              const next = nextValues[0];
              if (next === "global" || next === "projects") {
                void handleScopeModeChange(next);
              }
            }}
          >
            <ToggleGroupItem value="global" disabled={!canUpdateConfig || isBusy}>
              {gt({ context: "plugin scope" })`Global`}
            </ToggleGroupItem>
            <ToggleGroupItem value="projects" disabled={!canUpdateConfig || isBusy}>
              <T>Selected projects</T>
            </ToggleGroupItem>
          </ToggleGroup>
        </div>

        {plugin.scope.kind === "projects" ? (
          <ProjectChecklist
            projects={projects}
            selectedProjectIds={plugin.scope.projectIds}
            disabled={!canUpdateConfig || isBusy}
            onToggle={(projectId, checked) => void handleToggleProjectScope(projectId, checked)}
          />
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {settingsPages.length > 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              void navigate({
                to: "/settings/plugins/$pluginId",
                params: { pluginId: plugin.id },
              })
            }
          >
            <SlidersHorizontalIcon aria-hidden />
            <T>Open plugin settings</T>
          </Button>
        ) : null}

        {schemaFields.length > 0 ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() => setSettingsOpen((current) => !current)}
          >
            {settingsOpen ? <ChevronDownIcon aria-hidden /> : <ChevronRightIcon aria-hidden />}
            <Settings2Icon aria-hidden />
            <T>Settings</T>
          </Button>
        ) : null}

        <Button
          size="xs"
          variant="outline"
          disabled={!canReload || isBusy}
          onClick={() => void handleReload()}
        >
          {busyAction === "reload" ? <Spinner /> : <RefreshCwIcon aria-hidden />}
          {gt({ context: "verb, reload plugin" })`Reload`}
        </Button>

        {canUpdatePluginFromSource(plugin.source) ? (
          <Button
            size="xs"
            variant="outline"
            disabled={!canUpdateFromSource || isBusy}
            onClick={() => void handleUpdateFromSource()}
          >
            {busyAction === "update" ? <Spinner /> : <DownloadIcon aria-hidden />}
            {gt({ context: "verb, update plugin from source" })`Update`}
          </Button>
        ) : null}

        <Button size="xs" variant="outline" onClick={() => setLogsOpen((current) => !current)}>
          <ScrollTextIcon aria-hidden />
          {gt({ context: "plugin logs toggle" })`Logs`}
        </Button>

        {plugin.source.kind !== "repo-discovered" ? (
          confirmingUninstall ? (
            <div className="ms-auto flex items-center gap-1.5">
              <Button
                size="xs"
                variant="destructive"
                disabled={!canUninstall || isBusy}
                onClick={() => void handleUninstall()}
              >
                {busyAction === "uninstall" ? <Spinner /> : <Trash2Icon aria-hidden />}
                <T>Confirm uninstall</T>
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={isBusy}
                onClick={() => setConfirmingUninstall(false)}
              >
                {gt({ context: "cancel button" })`Cancel`}
              </Button>
            </div>
          ) : (
            <div className="ms-auto">
              <Button
                size="xs"
                variant="destructive-outline"
                disabled={!canUninstall || isBusy}
                onClick={() => setConfirmingUninstall(true)}
              >
                <Trash2Icon aria-hidden />
                {gt({ context: "verb, uninstall plugin" })`Uninstall`}
              </Button>
            </div>
          )
        ) : null}
      </div>

      {settingsOpen && schemaFields.length > 0 ? (
        <div className="space-y-2 pt-1">
          <PluginDeclarativeSettingsEditor
            plugin={plugin}
            fields={schemaFields}
            disabled={!canUpdateConfig || isBusy}
            onSaveGlobal={async (nextSettings) => {
              await updateConfig("settings", { settings: nextSettings });
            }}
          />
        </div>
      ) : null}

      {logsOpen ? <PluginLogsPanel environmentId={environmentId} pluginId={plugin.id} /> : null}
    </div>
  );
}

function EnvironmentPluginsManager({
  environmentId,
  scopedProjectId,
}: {
  readonly environmentId: EnvironmentId;
  readonly scopedProjectId: ProjectId | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const streamResult = useAtomValue(pluginStreamAtom(environmentId));
  const snapshot = usePluginsSnapshot(environmentId);
  const allProjects = useProjects();
  const environmentProjects = allProjects
    .filter((project) => project.environmentId === environmentId)
    .toSorted((left, right) => left.title.localeCompare(right.title));
  const clientErrors = usePluginUiRegistry((state) => state.clientErrors);
  const allSettingsPages = usePluginUiRegistry((state) => state.settingsPages);

  const canInstall = useAtomValue(installPluginCommand.permissionAtom(environmentId));
  const canUninstall = useAtomValue(uninstallPluginCommand.permissionAtom(environmentId));
  const canUpdateConfig = useAtomValue(updatePluginConfigCommand.permissionAtom(environmentId));
  const canReload = useAtomValue(reloadPluginCommand.permissionAtom(environmentId));
  const canUpdateFromSource = useAtomValue(
    updatePluginFromSourceCommand.permissionAtom(environmentId),
  );

  const [installOpen, setInstallOpen] = useState(false);
  const [reloadingAll, setReloadingAll] = useState(false);

  const handleReloadAll = async () => {
    if (!canReload || reloadingAll) return;
    setReloadingAll(true);
    const result = await runAtomCommand(
      registry,
      reloadPluginCommand,
      { environmentId, input: {} },
      { reportFailure: false },
    );
    setReloadingAll(false);
    if (result._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Reloaded all plugins` });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not reload plugins`,
        description: formatCommandFailure(result, gt`An error occurred while reloading.`, m),
      });
    }
  };

  const plugins = snapshot?.plugins ?? [];
  const builtins = snapshot?.builtins ?? [];
  const repoDiscovered = plugins
    .filter((plugin) => plugin.source.kind === "repo-discovered")
    .toSorted((left, right) => left.manifest.name.localeCompare(right.manifest.name));
  const installed = plugins
    .filter((plugin) => plugin.source.kind !== "repo-discovered")
    .toSorted((left, right) => left.manifest.name.localeCompare(right.manifest.name));

  const streamError =
    streamResult._tag === "Failure"
      ? formatStreamFailure(
          streamResult.cause,
          gt`Could not load plugins from this environment.`,
          m,
        )
      : null;
  const isInitialLoading =
    snapshot === null && streamError === null && AsyncResult.isWaiting(streamResult);

  return (
    <SettingsPageContainer>
      <SettingsSection
        id="plugins"
        title={gt`Plugins`}
        description={gt`Extend Ambly with server hooks, MCP tools, push gates, and custom UI panels.`}
        headerAction={
          <div className="flex items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={!canReload || reloadingAll}
              onClick={() => void handleReloadAll()}
            >
              {reloadingAll ? <Spinner /> : <RefreshCwIcon aria-hidden />}
              <T>Reload all</T>
            </Button>
            <Button
              size="sm"
              variant={installOpen ? "secondary" : "default"}
              disabled={!canInstall}
              onClick={() => setInstallOpen((current) => !current)}
            >
              <PlusIcon aria-hidden />
              <T>Install plugin</T>
            </Button>
          </div>
        }
      >
        {installOpen ? (
          <PluginInstallPanel
            environmentId={environmentId}
            projects={environmentProjects}
            defaultProjectId={scopedProjectId}
            canInstall={canInstall}
            onInstalled={() => setInstallOpen(false)}
            onClose={() => setInstallOpen(false)}
          />
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 text-xs text-muted-foreground sm:px-4">
            <span>
              {gt`${plural(
                { count: plugins.length },
                {
                  "=0": "No plugins installed on this environment.",
                  one: part`${{ count: plugins.length }} plugin available on this environment.`,
                  other: part`${{ count: plugins.length }} plugins available on this environment.`,
                },
              )}`}
            </span>
            {!canInstall ? (
              <span>
                <T>Read-only connection: plugin installation is disabled.</T>
              </span>
            ) : null}
          </div>
        )}
      </SettingsSection>

      {streamError ? (
        <Alert variant="error">
          <TriangleAlertIcon aria-hidden />
          <AlertTitle>
            <T>Could not sync plugins</T>
          </AlertTitle>
          <AlertDescription>{streamError}</AlertDescription>
        </Alert>
      ) : null}

      <BuiltinPluginsStrip
        environmentId={environmentId}
        builtins={builtins}
        canInstall={canInstall}
      />

      {repoDiscovered.length > 0 ? (
        <SettingsSection
          id="plugins-recommended"
          title={gt`Recommended by project`}
          description={gt`Discovered in project repositories on this environment. Review and trust before enabling.`}
        >
          {repoDiscovered.map((plugin) => {
            const key = pluginRecordKey(environmentId, plugin.id);
            const pluginPages = allSettingsPages.filter(
              (page) => page.environmentId === environmentId && page.pluginId === plugin.id,
            );
            return (
              <PluginCard
                key={plugin.id}
                environmentId={environmentId}
                plugin={plugin}
                projects={environmentProjects}
                scopedProjectId={scopedProjectId}
                clientError={Object.hasOwn(clientErrors, key) ? clientErrors[key] : undefined}
                settingsPages={pluginPages}
                canUpdateConfig={canUpdateConfig}
                canReload={canReload}
                canUpdateFromSource={canUpdateFromSource}
                canUninstall={canUninstall}
              />
            );
          })}
        </SettingsSection>
      ) : null}

      <SettingsSection id="plugins-installed" title={gt`Installed plugins`}>
        {isInitialLoading ? (
          <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
            <Spinner />
            <T>Loading plugins...</T>
          </div>
        ) : installed.length === 0 ? (
          <div className="py-6">
            <Empty size="compact">
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <PuzzleIcon />
                </EmptyMedia>
                <EmptyTitle>
                  <T>No installed plugins</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Install a built-in example above or add a plugin from a local directory or Git
                    repository.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
              {canInstall && !installOpen ? (
                <EmptyContent>
                  <Button size="sm" variant="outline" onClick={() => setInstallOpen(true)}>
                    <PlusIcon aria-hidden />
                    <T>Install plugin</T>
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          </div>
        ) : (
          installed.map((plugin) => {
            const key = pluginRecordKey(environmentId, plugin.id);
            const pluginPages = allSettingsPages.filter(
              (page) => page.environmentId === environmentId && page.pluginId === plugin.id,
            );
            return (
              <PluginCard
                key={plugin.id}
                environmentId={environmentId}
                plugin={plugin}
                projects={environmentProjects}
                scopedProjectId={scopedProjectId}
                clientError={Object.hasOwn(clientErrors, key) ? clientErrors[key] : undefined}
                settingsPages={pluginPages}
                canUpdateConfig={canUpdateConfig}
                canReload={canReload}
                canUpdateFromSource={canUpdateFromSource}
                canUninstall={canUninstall}
              />
            );
          })
        )}
      </SettingsSection>
    </SettingsPageContainer>
  );
}

function PluginsEnvironmentGuard({
  children,
}: {
  readonly children: (resolved: {
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId | null;
  }) => ReactNode;
}) {
  const gt = useGT();
  const { environment, target } = useSettingsScope();
  const { environments } = useEnvironments();

  if (environment === null) {
    return (
      <SettingsPageContainer>
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PuzzleIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>No connected environment</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Connect an environment to view and manage plugins.</T>
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      </SettingsPageContainer>
    );
  }

  const supportsPlugins = environment.serverConfig?.environment.capabilities.plugins === true;
  if (!supportsPlugins) {
    const eligibleEnvironmentIds = environments
      .filter(
        (candidate) =>
          candidate.connection.phase === "connected" &&
          candidate.serverConfig?.environment.capabilities.plugins === true,
      )
      .map((candidate) => candidate.environmentId);

    if (eligibleEnvironmentIds.length > 0) {
      return (
        <SettingsScopeNotice target="environment" eligibleEnvironmentIds={eligibleEnvironmentIds}>
          {gt`Plugins require a supporting environment. Choose one to continue.`}
        </SettingsScopeNotice>
      );
    }

    return (
      <SettingsPageContainer>
        <Alert variant="info">
          <InfoIcon aria-hidden />
          <AlertTitle>
            <T>Plugins unavailable on this environment</T>
          </AlertTitle>
          <AlertDescription>
            <T>
              Update the server on <Var>{environment.label}</Var> to a version that supports
              plugins.
            </T>
          </AlertDescription>
        </Alert>
      </SettingsPageContainer>
    );
  }

  return (
    <>
      {children({
        environmentId: environment.environmentId,
        projectId: target?.projectId ?? null,
      })}
    </>
  );
}

export function PluginsSettings() {
  return (
    <PluginsEnvironmentGuard>
      {({ environmentId, projectId }) => (
        <EnvironmentPluginsManager
          key={environmentId}
          environmentId={environmentId}
          scopedProjectId={projectId}
        />
      )}
    </PluginsEnvironmentGuard>
  );
}

function PluginDetailContent({
  environmentId,
  projectId,
  pluginId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly pluginId: string;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const registry = useContext(RegistryContext);
  const currentHash = useLocation({ select: (location) => location.hash.replace(/^#/, "") });
  const plugins = usePluginsList(environmentId);
  const allProjects = useProjects();
  const environmentProjects = allProjects
    .filter((project) => project.environmentId === environmentId)
    .toSorted((left, right) => left.title.localeCompare(right.title));

  const settingsPages = usePluginUiRegistry((state) => state.settingsPages);
  const loadedRevisions = usePluginUiRegistry((state) => state.loadedRevisions);
  const clientErrors = usePluginUiRegistry((state) => state.clientErrors);

  const canUpdateConfig = useAtomValue(updatePluginConfigCommand.permissionAtom(environmentId));
  const canReload = useAtomValue(reloadPluginCommand.permissionAtom(environmentId));
  const canUpdateFromSource = useAtomValue(
    updatePluginFromSourceCommand.permissionAtom(environmentId),
  );
  const canUninstall = useAtomValue(uninstallPluginCommand.permissionAtom(environmentId));

  const record = plugins.find((candidate) => candidate.id === pluginId) ?? null;
  const matchingPages = settingsPages.filter(
    (page) =>
      page.environmentId === environmentId &&
      (page.pluginId === pluginId || page.slug === pluginId),
  );
  const activePage =
    matchingPages.find((page) => page.slug === currentHash) ?? matchingPages[0] ?? null;

  const backHeader = (
    <div className="flex items-center justify-between gap-2">
      <Button
        size="sm"
        variant="ghost"
        onClick={() => void navigate({ to: "/settings/plugins", replace: true })}
      >
        <ArrowLeftIcon aria-hidden />
        <T>Back to plugins</T>
      </Button>
    </div>
  );

  if (!record) {
    return (
      <SettingsPageContainer>
        {backHeader}
        <Empty size="compact">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <PuzzleIcon />
            </EmptyMedia>
            <EmptyTitle>
              <T>Plugin not found</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>
                No plugin matching <Var>{pluginId}</Var> is installed on this environment.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void navigate({ to: "/settings/plugins", replace: true })}
            >
              <T>View all plugins</T>
            </Button>
          </EmptyContent>
        </Empty>
      </SettingsPageContainer>
    );
  }

  if (activePage && record.enabled) {
    const key = pluginRecordKey(environmentId, record.id);
    const resetKey = Object.hasOwn(loadedRevisions, key) ? loadedRevisions[key] : undefined;
    const updateSettings = createPluginSettingsUpdater(
      registry,
      environmentId,
      record.id,
      canUpdateConfig,
      gt`This connection lacks permission to update plugin settings.`,
    );
    const pageProps: PluginSettingsPageProps = {
      environmentId,
      projectId,
      threadId: null,
      pluginId: record.id,
      record,
      updateSettings,
    };

    return (
      <SettingsPageContainer>
        {backHeader}
        <SettingsSection
          title={activePage.title}
          icon={
            <PluginIconGlyph
              className="size-4 shrink-0"
              name={activePage.icon ?? record.manifest.icon}
            />
          }
          description={activePage.description ?? record.manifest.description}
          headerAction={
            matchingPages.length > 1 ? (
              <ToggleGroup
                value={[activePage.slug]}
                onValueChange={(nextValues) => {
                  const nextSlug = nextValues[0];
                  if (typeof nextSlug === "string" && nextSlug.length > 0) {
                    void navigate({
                      to: "/settings/plugins/$pluginId",
                      params: { pluginId: record.id },
                      hash: nextSlug,
                      replace: true,
                    });
                  }
                }}
              >
                {matchingPages.map((page) => (
                  <ToggleGroupItem key={page.slug} value={page.slug}>
                    {page.title}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            ) : undefined
          }
        >
          <div className="p-3 sm:p-4">
            <PluginErrorBoundary
              pluginId={record.id}
              pluginName={record.manifest.name}
              resetKey={resetKey}
              onReload={
                canReload
                  ? () => {
                      void runAtomCommand(
                        registry,
                        reloadPluginCommand,
                        { environmentId, input: { pluginId: record.id } },
                        { reportFailure: false },
                      );
                    }
                  : undefined
              }
              onDisable={
                canUpdateConfig
                  ? () => {
                      void runAtomCommand(
                        registry,
                        updatePluginConfigCommand,
                        { environmentId, input: { pluginId: record.id, enabled: false } },
                        { reportFailure: false },
                      );
                    }
                  : undefined
              }
            >
              <PluginRenderedElement component={activePage.render} componentProps={pageProps} />
            </PluginErrorBoundary>
          </div>
        </SettingsSection>
      </SettingsPageContainer>
    );
  }

  const key = pluginRecordKey(environmentId, record.id);
  return (
    <SettingsPageContainer>
      {backHeader}
      <SettingsSection title={record.manifest.name}>
        <PluginCard
          environmentId={environmentId}
          plugin={record}
          projects={environmentProjects}
          scopedProjectId={projectId}
          clientError={Object.hasOwn(clientErrors, key) ? clientErrors[key] : undefined}
          settingsPages={matchingPages}
          canUpdateConfig={canUpdateConfig}
          canReload={canReload}
          canUpdateFromSource={canUpdateFromSource}
          canUninstall={canUninstall}
          defaultSettingsOpen
        />
      </SettingsSection>
    </SettingsPageContainer>
  );
}

export function PluginDetailSettingsPage({ pluginId }: { readonly pluginId: string }) {
  return (
    <PluginsEnvironmentGuard>
      {({ environmentId, projectId }) => (
        <PluginDetailContent
          key={`${environmentId}:${pluginId}`}
          environmentId={environmentId}
          projectId={projectId}
          pluginId={pluginId}
        />
      )}
    </PluginsEnvironmentGuard>
  );
}

function ProjectMemberPluginRow({
  environmentId,
  projectId,
  plugin,
  canUpdateConfig,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly plugin: PluginRecord;
  readonly canUpdateConfig: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const [busy, setBusy] = useState(false);

  const isGlobal = plugin.scope.kind === "global";
  const isUntrustedRepo = plugin.source.kind === "repo-discovered" && !plugin.trusted;
  const isActive = isPluginActiveForProject(plugin, projectId);
  const overridableFields = (plugin.manifest.settingsSchema ?? []).filter(
    (field) => field.projectOverridable === true,
  );

  const updatePlugin = async (patch: {
    readonly enabled?: boolean;
    readonly trusted?: boolean;
    readonly scope?: PluginScope;
    readonly projectSettings?: Record<string, unknown>;
  }) => {
    if (!canUpdateConfig || busy) return;
    setBusy(true);
    const result = await runAtomCommand(
      registry,
      updatePluginConfigCommand,
      {
        environmentId,
        input: {
          pluginId: plugin.id,
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.trusted !== undefined ? { trusted: patch.trusted } : {}),
          ...(patch.scope !== undefined ? { scope: patch.scope } : {}),
          ...(patch.projectSettings !== undefined
            ? { projectId, projectSettings: patch.projectSettings }
            : {}),
        },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: gt`Could not update ${{ name: plugin.manifest.name }}`,
        description: formatCommandFailure(result, gt`An error occurred.`, m),
      });
    }
  };

  const handleProjectSwitch = async (checked: boolean) => {
    if (plugin.scope.kind !== "projects") return;
    const nextProjectIds = checked
      ? plugin.scope.projectIds.includes(projectId)
        ? plugin.scope.projectIds
        : [...plugin.scope.projectIds, projectId]
      : plugin.scope.projectIds.filter((id) => id !== projectId);
    await updatePlugin({
      ...(checked && !plugin.enabled ? { enabled: true } : {}),
      scope: { kind: "projects", projectIds: [...nextProjectIds] },
    });
  };

  const handleTrustForProject = async () => {
    const scope: PluginScope | undefined =
      plugin.scope.kind === "projects"
        ? {
            kind: "projects",
            projectIds: plugin.scope.projectIds.includes(projectId)
              ? [...plugin.scope.projectIds]
              : [...plugin.scope.projectIds, projectId],
          }
        : undefined;
    await updatePlugin({
      trusted: true,
      enabled: true,
      ...(scope !== undefined ? { scope } : {}),
    });
  };

  const statusNote = isUntrustedRepo
    ? gt`Discovered in this project repository. Trust before enabling.`
    : isGlobal
      ? plugin.enabled
        ? gt`Global plugin active across all projects on this environment.`
        : gt`Global plugin currently disabled in Plugins settings.`
      : isActive
        ? gt`Active in this project.`
        : gt`Not active in this project.`;

  return (
    <SettingsRow
      title={
        <span className="flex flex-wrap items-center gap-1.5">
          <PluginIconGlyph
            className="size-3.5 shrink-0 text-muted-foreground"
            name={plugin.manifest.icon}
          />
          <span>{plugin.manifest.name}</span>
          {isGlobal ? (
            <Badge size="sm" variant="secondary">
              {gt({ context: "plugin scope" })`Global`}
            </Badge>
          ) : null}
          {!plugin.enabled && !isUntrustedRepo ? (
            <Badge size="sm" variant="secondary">
              {gt({ context: "plugin runtime status" })`Inactive`}
            </Badge>
          ) : null}
        </span>
      }
      description={plugin.manifest.description ?? statusNote}
      status={plugin.manifest.description ? statusNote : undefined}
      control={
        isUntrustedRepo ? (
          <Button
            size="xs"
            variant="default"
            disabled={!canUpdateConfig || busy}
            onClick={() => void handleTrustForProject()}
          >
            {busy ? <Spinner /> : <ShieldCheckIcon aria-hidden />}
            <T>Trust &amp; enable</T>
          </Button>
        ) : (
          <SharedTooltipTrigger
            label={
              isGlobal
                ? gt`Global plugins apply to every project. Change scope in Plugins settings.`
                : gt`Toggle ${{ name: plugin.manifest.name }} for this project`
            }
            render={<span className="inline-flex" />}
          >
            <Switch
              checked={isActive}
              disabled={!canUpdateConfig || busy || isGlobal}
              aria-label={gt`Active in this project: ${{ name: plugin.manifest.name }}`}
              onCheckedChange={(checked) => void handleProjectSwitch(Boolean(checked))}
            />
          </SharedTooltipTrigger>
        )
      }
    >
      {overridableFields.length > 0 && isActive ? (
        <div className="pb-2 pt-2">
          <PluginDeclarativeSettingsEditor
            plugin={plugin}
            fields={overridableFields}
            projectId={projectId}
            disabled={!canUpdateConfig || busy}
            onSaveProject={async (nextProjectSettings) => {
              await updatePlugin({ projectSettings: nextProjectSettings });
            }}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

function ProjectMemberPluginsBlock({
  member,
  showEnvironmentHeader,
}: {
  readonly member: SidebarProjectGroupMember;
  readonly showEnvironmentHeader: boolean;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const plugins = usePluginsList(member.environmentId).toSorted((left, right) =>
    left.manifest.name.localeCompare(right.manifest.name),
  );
  const canUpdateConfig = useAtomValue(
    updatePluginConfigCommand.permissionAtom(member.environmentId),
  );

  return (
    <SettingsSection
      title={
        showEnvironmentHeader && member.environmentLabel
          ? gt`Plugins (${{ environment: member.environmentLabel }})`
          : gt`Plugins`
      }
      headerAction={
        <Button
          size="xs"
          variant="outline"
          onClick={() => void navigate({ to: "/settings/plugins" })}
        >
          <T>Manage plugins</T>
        </Button>
      }
    >
      {plugins.length === 0 ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <T>No plugins installed on this environment yet.</T>
        </p>
      ) : (
        plugins.map((plugin) => (
          <ProjectMemberPluginRow
            key={plugin.id}
            environmentId={member.environmentId}
            projectId={member.id}
            plugin={plugin}
            canUpdateConfig={canUpdateConfig}
          />
        ))
      )}
    </SettingsSection>
  );
}

export function ProjectPluginsSettings({
  members,
}: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const { environments } = useEnvironments();
  const environmentById = new Map(
    environments.map((environment) => [environment.environmentId, environment]),
  );

  const seen = new Set<string>();
  const supportedMembers: Array<SidebarProjectGroupMember> = [];
  for (const member of members) {
    const key = `${member.environmentId}:${member.id}`;
    if (seen.has(key)) continue;
    const environment = environmentById.get(member.environmentId);
    if (
      environment?.connection.phase === "connected" &&
      environment.serverConfig?.environment.capabilities.plugins === true
    ) {
      seen.add(key);
      supportedMembers.push(member);
    }
  }

  if (supportedMembers.length === 0) return null;

  return (
    <>
      {supportedMembers.map((member) => (
        <ProjectMemberPluginsBlock
          key={`${member.environmentId}:${member.id}`}
          member={member}
          showEnvironmentHeader={supportedMembers.length > 1}
        />
      ))}
    </>
  );
}
