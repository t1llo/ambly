import { useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { WorkLogBlock } from "./WorkLog";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2TurnItem } from "@t3tools/contracts/orchestrationV2";
import type { PluginId } from "@t3tools/contracts/plugins";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadShell } from "../../state/entities";
import { reloadPluginCommand, updatePluginConfigCommand } from "../../state/plugins";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { createElement, Fragment, use, type ComponentType } from "react";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { FeedbackRequestCard } from "./FeedbackRequestCard";
import { HandoffRequestCard } from "./HandoffRequestCard";
import { LinkRequestCard } from "./LinkRequestCard";
import { SecretRequestCard } from "./SecretRequestCard";
import { TimelineRowCtx, type TimelineRow } from "./timelineRowContext";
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
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly item: SubagentTurnItem;
}) {
  const hasDecorators = usePluginUiRegistry((state) => state.subagentDecorators.length > 0);
  if (!hasDecorators) return null;
  return (
    <PluginSubagentDecoratorsList environmentId={environmentId} threadRef={threadRef} item={item} />
  );
}

function PluginSubagentDecoratorsList({
  environmentId,
  threadRef,
  item,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef | null;
  readonly item: SubagentTurnItem;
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
  const resolvedStatus = liveAgentStatus ?? item.status;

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
  const gt = useGT();
  const { item, visibility } = row.projectedItem;
  const retryRunId =
    visibility === "local" &&
    item.type === "run_interrupt_result" &&
    item.runId !== null &&
    ctx.retryableWorkspacePreparationRunIds.has(item.runId)
      ? item.runId
      : null;
  if (item.type === "subagent") {
    const disclosure = row.agentDisclosure;
    const Chevron = disclosure?.expanded ? ChevronUpIcon : ChevronDownIcon;
    return (
      <WorkLogBlock continues={row.continuesWorkLog}>
        {(row.subagents ?? [row.projectedItem]).map(({ item: child }) => (
          <Fragment key={child.id}>
            <V2LifecycleRow
              environmentId={ctx.activeThreadEnvironmentId}
              item={child}
              runs={ctx.runs}
              onOpenThread={ctx.onOpenThread}
            />
            {child.type === "subagent" ? (
              <PluginSubagentDecorators
                environmentId={ctx.activeThreadEnvironmentId}
                threadRef={ctx.threadRef}
                item={child}
              />
            ) : null}
          </Fragment>
        ))}
        {disclosure ? (
          <button
            type="button"
            aria-expanded={disclosure.expanded}
            data-scroll-anchor-ignore
            onClick={() => ctx.onToggleWorkGroup(disclosure.groupId, row.id)}
            className="ms-7 flex min-h-6 cursor-pointer select-none items-center gap-1 rounded-md px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          >
            {disclosure.expanded ? gt`Show less` : gt`Show ${{ count: disclosure.count }} more`}
            <Chevron aria-hidden className="size-3.5 shrink-0" />
          </button>
        ) : null}
      </WorkLogBlock>
    );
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
  const lifecycleRow = (
    <V2LifecycleRow
      environmentId={ctx.activeThreadEnvironmentId}
      item={item}
      resourceSummary={row.resourceSummary}
      stoppedBy={row.stoppedBy}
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
