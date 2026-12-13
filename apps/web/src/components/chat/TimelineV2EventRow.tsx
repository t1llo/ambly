import { WorkLogBlock } from "./WorkLog";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  OrchestrationV2TurnItem,
  PluginId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadShell } from "../../state/entities";
import { reloadPluginCommand, updatePluginConfigCommand } from "../../state/plugins";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import {
  subagentGroupSummary,
  summarizeSubagentStatuses,
} from "@t3tools/client-runtime/state/subagent-display";
import { useGT, useMessages, plural, part } from "gt-react";
import { createElement, memo, use, useState, type ComponentType } from "react";
import { ChevronDownIcon } from "lucide-react";
import { cn } from "~/lib/utils";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../ui/collapsible";
import { EnvironmentSubagentAvatar, SubagentElapsed, V2LifecycleRow } from "./V2LifecycleRow";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
import { subagentGroupTiming } from "./TimelineV2EventRow.logic";
import { PluginErrorBoundary } from "../../plugins/PluginErrorBoundary";
import type {
  PluginSubagentContext,
  PluginSubagentDecoratorProps,
} from "../../plugins/pluginTypes";
import {
  isRegistrationActiveForContext,
  pluginRecordKey,
  usePluginUiRegistry,
} from "../../plugins/pluginUiRegistry";

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { type: "subagent" }>;

function safeEvaluateSubagentWhen(
  when: ((ctx: PluginSubagentContext) => boolean) | undefined,
  ctx: PluginSubagentContext,
): boolean {
  if (!when) return true;
  try {
    return when(ctx);
  } catch {
    return false;
  }
}

function reloadPluginInEnvironment(environmentId: EnvironmentId, pluginId: PluginId): void {
  void runAtomCommand(
    appAtomRegistry,
    reloadPluginCommand,
    { environmentId, input: { pluginId } },
    { reportFailure: false },
  );
}

function disablePluginInEnvironment(environmentId: EnvironmentId, pluginId: PluginId): void {
  void runAtomCommand(
    appAtomRegistry,
    updatePluginConfigCommand,
    { environmentId, input: { pluginId, enabled: false } },
    { reportFailure: false },
  );
}

function PluginSubagentDecoratorElement({
  component,
  componentProps,
}: {
  readonly component: ComponentType<PluginSubagentDecoratorProps>;
  readonly componentProps: PluginSubagentDecoratorProps;
}) {
  return createElement(component, componentProps);
}

function PluginSubagentDecorators({
  environmentId,
  threadRef,
  item,
  liveStatus,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly item: SubagentTurnItem;
  readonly liveStatus?: string | undefined;
}) {
  const hasDecorators = usePluginUiRegistry((state) => state.subagentDecorators.length > 0);
  if (!hasDecorators) return null;
  return (
    <PluginSubagentDecoratorsList
      environmentId={environmentId}
      threadRef={threadRef}
      item={item}
      liveStatus={liveStatus}
    />
  );
}

function PluginSubagentDecoratorsList({
  environmentId,
  threadRef,
  item,
  liveStatus,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly item: SubagentTurnItem;
  readonly liveStatus?: string | undefined;
}) {
  const decorators = usePluginUiRegistry((state) => state.subagentDecorators);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const loadedRevisions = usePluginUiRegistry((state) => state.loadedRevisions);
  const parentRef = scopeThreadRef(environmentId, item.threadId);
  const threadShell = useThreadShell(threadRef ?? parentRef);
  const liveAgentStatus = useAtomValue(
    environmentThreadDetails.threadAtom(parentRef),
    (thread) => thread?.projection.subagents.find((agent) => agent.id === item.subagentId)?.status,
  );
  const projectId = threadShell?.projectId ?? null;
  const threadId = threadRef?.threadId ?? item.threadId;
  const resolvedStatus = liveStatus ?? liveAgentStatus ?? item.status;

  const visible = decorators.filter((decorator) => {
    if (!isRegistrationActiveForContext(decorator, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateSubagentWhen(decorator.when, {
      environmentId: decorator.environmentId,
      projectId,
      threadId,
      subagentId: item.subagentId,
      childThreadId: item.childThreadId ?? null,
      role: item.title ?? null,
      status: resolvedStatus,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className="flex min-w-0 flex-wrap items-center gap-1.5 px-2 pb-1"
      data-slot="plugin-subagent-decorators"
    >
      {visible.map((decorator) => {
        const key = pluginRecordKey(decorator.environmentId, decorator.pluginId);
        const record = Object.hasOwn(pluginRecords, key) ? pluginRecords[key] : undefined;
        const resetKey = Object.hasOwn(loadedRevisions, key) ? loadedRevisions[key] : undefined;
        return (
          <PluginErrorBoundary
            compact
            key={`${decorator.environmentId}:${decorator.pluginId}:${decorator.id}`}
            onDisable={() =>
              disablePluginInEnvironment(decorator.environmentId, decorator.pluginId)
            }
            onReload={() => reloadPluginInEnvironment(decorator.environmentId, decorator.pluginId)}
            pluginId={decorator.pluginId}
            pluginName={record?.manifest.name}
            resetKey={resetKey}
          >
            <PluginSubagentDecoratorElement
              component={decorator.render}
              componentProps={{
                environmentId: decorator.environmentId,
                projectId,
                threadId,
                pluginId: decorator.pluginId,
                subagentId: item.subagentId,
                childThreadId: item.childThreadId ?? null,
                role: item.title ?? null,
                status: resolvedStatus,
              }}
            />
          </PluginErrorBoundary>
        );
      })}
    </div>
  );
}

export function V2EventTimelineRow({ row }: { row: Extract<TimelineRow, { kind: "event" }> }) {
  const ctx = use(TimelineRowCtx);
  const { item, visibility } = row.projectedItem;
  const retryRunId =
    visibility === "local" &&
    item.type === "run_interrupt_result" &&
    item.runId !== null &&
    ctx.retryableWorkspacePreparationRunIds.has(item.runId)
      ? item.runId
      : null;
  if (item.type === "subagent" && (row.subagents?.length ?? 1) > 1) {
    return <V2SubagentGroup key={`${ctx.routeThreadKey}:${row.id}`} row={row} />;
  }
  if (item.type === "secret_request") {
    return (
      <SecretRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "feedback_request") {
    return (
      <FeedbackRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "handoff_request") {
    return (
      <HandoffRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "link_request") {
    return (
      <LinkRequestCard
        environmentId={ctx.activeThreadEnvironmentId}
        item={item}
        visibility={visibility}
      />
    );
  }
  if (item.type === "subagent") {
    return (
      <>
        <V2LifecycleRow
          environmentId={ctx.activeThreadEnvironmentId}
          item={item}
          resourceSummary={row.resourceSummary}
          runs={ctx.runs}
          onOpenThread={ctx.onOpenThread}
        />
        <PluginSubagentDecorators
          environmentId={ctx.activeThreadEnvironmentId}
          threadRef={ctx.threadRef}
          item={item}
        />
      </>
    );
  }
  const lifecycleRow = (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
      runs={ctx.runs}
      onOpenThread={ctx.onOpenThread}
      onRetryWorkspacePreparation={
        retryRunId === null ? undefined : () => ctx.onRetryWorkspacePreparation?.(retryRunId)
      }
    />
  );
  return item.type === "run_interrupt_result" ? (
    <WorkLogBlock continues={row.continuesWorkLog}>{lifecycleRow}</WorkLogBlock>
  ) : (
    lifecycleRow
  );
}

const V2SubagentGroup = memo(function V2SubagentGroup({
  row,
}: {
  row: Extract<TimelineRow, { kind: "event" }>;
}) {
  const ctx = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const groupId = `subagent-group:${row.id}`;
  const [expanded, setExpanded] = useState(() =>
    ctx.workGroupViewState.expandedEntries.has(groupId),
  );
  const members = (row.subagents ?? [row.projectedItem]).flatMap(({ item }) =>
    item.type === "subagent" ? [item] : [],
  );
  const liveAgents = useAtomValue(
    environmentThreadDetails.threadAtom(
      scopeThreadRef(ctx.activeThreadEnvironmentId, row.projectedItem.item.threadId),
    ),
    (thread) => thread?.projection.subagents,
  );
  const agents = members.map((item) => {
    const live = liveAgents?.find((agent) => agent.id === item.subagentId);
    return {
      item,
      status: live?.status ?? item.status,
      startedAt: live?.startedAt ?? item.startedAt,
      completedAt: live?.completedAt ?? item.completedAt,
    };
  });
  const summary = subagentGroupSummary(agents, m);
  const label = gt`${plural(
    { count: members.length },
    {
      one: part`${{ count: members.length }} subagent`,
      other: part`${{ count: members.length }} subagents`,
    },
  )}`;
  const statusSummary = summarizeSubagentStatuses(
    agents.map(({ status }) => status),
    m,
  );
  const toggleExpanded = (open: boolean) => {
    ctx.onToggleWorkEntry(row.id);
    if (open) ctx.workGroupViewState.expandedEntries.add(groupId);
    else ctx.workGroupViewState.expandedEntries.delete(groupId);
    setExpanded(open);
  };
  return (
    <WorkLogBlock continues={row.continuesWorkLog}>
      <Collapsible open={expanded} onOpenChange={toggleExpanded} data-subagent-group>
        {/* pr-3.25 matches the panel border, padding, and row inset so the times line up. */}
        <CollapsibleTrigger
          aria-label={label}
          aria-description={statusSummary}
          className={cn(
            "flex w-full min-w-0 items-center gap-2.5 py-2 pr-3.25 text-left transition-opacity hover:opacity-100",
            expanded || summary.active
              ? "text-foreground opacity-100"
              : "text-muted-foreground opacity-55",
          )}
        >
          <span className="flex shrink-0 items-center -space-x-1.5" aria-hidden>
            {agents.slice(0, 3).map(({ item, status }) => (
              <EnvironmentSubagentAvatar
                key={item.id}
                environmentId={ctx.activeThreadEnvironmentId}
                providerInstanceId={item.providerInstanceId}
                driver={item.driver}
                remote={item.remoteChild}
                status={agents.length === 1 ? status : undefined}
              />
            ))}
            {agents.length > 3 ? (
              <span className="relative inline-flex size-6 items-center justify-center rounded-full bg-muted text-3xs font-medium text-muted-foreground ring-2 ring-background">
                +{agents.length - 3}
              </span>
            ) : null}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs font-semibold">{label}</span>
            <span
              className={cn(
                "block truncate text-3xs text-muted-foreground",
                summary.active ? "text-info" : summary.failed && "text-destructive",
              )}
            >
              {statusSummary}
            </span>
          </span>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            <SubagentElapsed agent={subagentGroupTiming(agents)} />
          </span>
          <ChevronDownIcon
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
        {/* Virtualized rows must settle before disclosure scroll anchoring resumes. */}
        <CollapsiblePanel animate={false}>
          {expanded ? (
            <div className="mt-1 mb-1 rounded-lg border border-border/60 bg-card/30 p-1">
              {agents.map(({ item, status }) => (
                <div key={item.id} className="min-w-0">
                  <V2LifecycleRow
                    environmentId={ctx.activeThreadEnvironmentId}
                    item={item}
                    runs={ctx.runs}
                    onOpenThread={ctx.onOpenThread}
                  />
                  <PluginSubagentDecorators
                    environmentId={ctx.activeThreadEnvironmentId}
                    threadRef={ctx.threadRef}
                    item={item}
                    liveStatus={status}
                  />
                </div>
              ))}
            </div>
          ) : null}
        </CollapsiblePanel>
      </Collapsible>
    </WorkLogBlock>
  );
});
