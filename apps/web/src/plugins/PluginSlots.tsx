import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isPluginActiveForProject,
  type PluginDeclarativeBadge,
  type PluginId,
} from "@t3tools/contracts/plugins";
import { T } from "gt-react";
import { PuzzleIcon } from "lucide-react";
import { createElement, type ComponentType, type ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import {
  Dialog,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../components/ui/dialog";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../components/ui/empty";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar";
import { cn } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { reloadPluginCommand, updatePluginConfigCommand } from "../state/plugins";
import { PluginErrorBoundary } from "./PluginErrorBoundary";
import { getPluginIcon } from "./pluginHostBridge";
import type {
  PluginBadgeDescriptor,
  PluginBrowserToolbarContext,
  PluginChatBannerPlacement,
  PluginComponentProps,
  PluginSidebarNavItemReg,
  PluginSidebarSectionPlacement,
  PluginThreadBadgeContext,
  PluginThreadDetailsContext,
  PluginTone,
  PluginUiContext,
  ScopedPluginRecord,
} from "./pluginTypes";
import {
  getPluginHostControllers,
  isRegistrationActiveForContext,
  normalizePluginViewPath,
  pluginRecordKey,
  resolvePluginViewProjectId,
  usePluginUiRegistry,
} from "./pluginUiRegistry";

type BadgeVariant = "secondary" | "info" | "success" | "warning" | "error";

function toneToBadgeVariant(tone: PluginTone | undefined): BadgeVariant {
  switch (tone) {
    case "info":
      return "info";
    case "success":
      return "success";
    case "warning":
      return "warning";
    case "danger":
      return "error";
    case "neutral":
    case undefined:
      return "secondary";
  }
}

function safeEvaluateWhen<C>(when: ((ctx: C) => boolean) | undefined, ctx: C): boolean {
  if (!when) return true;
  try {
    return when(ctx);
  } catch {
    return false;
  }
}

function safeResolveNavBadge(
  badge: PluginSidebarNavItemReg["badge"],
  ctx: PluginUiContext,
): string | number | null {
  if (badge === undefined) return null;
  if (typeof badge !== "function") return badge;
  try {
    return badge(ctx) ?? null;
  } catch {
    return null;
  }
}

function safeResolveThreadBadge(
  resolve: ((ctx: PluginThreadBadgeContext) => PluginBadgeDescriptor | null) | undefined,
  ctx: PluginThreadBadgeContext,
): PluginBadgeDescriptor | null {
  if (!resolve) return null;
  try {
    return resolve(ctx);
  } catch {
    return null;
  }
}

function runSafeCallback<A extends ReadonlyArray<unknown>>(
  fn: ((...args: A) => void | Promise<void>) | undefined,
  ...args: A
): void {
  if (!fn) return;
  try {
    const maybePromise = fn(...args);
    if (maybePromise && typeof maybePromise.catch === "function") {
      void maybePromise.catch((error: unknown) => {
        console.error("[plugins] slot action failed", error);
      });
    }
  } catch (error) {
    console.error("[plugins] slot action threw", error);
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

function readPluginRecord(
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  environmentId: EnvironmentId,
  pluginId: PluginId,
): ScopedPluginRecord | undefined {
  const key = pluginRecordKey(environmentId, pluginId);
  return Object.hasOwn(pluginRecords, key) ? pluginRecords[key] : undefined;
}

function PluginSlotGuard({
  environmentId,
  pluginId,
  compact = false,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly compact?: boolean;
  readonly children: ReactNode;
}) {
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const loadedRevisions = usePluginUiRegistry((state) => state.loadedRevisions);
  const key = pluginRecordKey(environmentId, pluginId);
  const record = Object.hasOwn(pluginRecords, key) ? pluginRecords[key] : undefined;
  const resetKey = Object.hasOwn(loadedRevisions, key) ? loadedRevisions[key] : undefined;

  return (
    <PluginErrorBoundary
      compact={compact}
      onDisable={() => disablePluginInEnvironment(environmentId, pluginId)}
      onReload={() => reloadPluginInEnvironment(environmentId, pluginId)}
      pluginId={pluginId}
      pluginName={record?.manifest.name}
      resetKey={resetKey}
    >
      {children}
    </PluginErrorBoundary>
  );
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

function PluginIconGlyph({
  name,
  className,
}: {
  readonly name: string | undefined;
  readonly className?: string;
}) {
  const IconComponent = getPluginIcon(name);
  return createElement(IconComponent, { "aria-hidden": true, className });
}

function navigatePluginNavItem(
  item: PluginSidebarNavItemReg,
  ctx: PluginUiContext,
  onNavigate?: (path: string) => void,
): void {
  if (item.onClick) {
    runSafeCallback(item.onClick, ctx);
    return;
  }
  if (item.viewPath !== undefined) {
    const normalized = normalizePluginViewPath(item.viewPath);
    const state = usePluginUiRegistry.getState();
    const view = state.views.find(
      (candidate) =>
        candidate.environmentId === item.environmentId &&
        candidate.pluginId === item.pluginId &&
        normalizePluginViewPath(candidate.path) === normalized,
    );
    if (view?.modal) {
      state.setActiveModalView({
        environmentId: item.environmentId,
        pluginId: item.pluginId,
        viewPath: normalized,
      });
      return;
    }
    const baseTarget =
      normalized.length > 0
        ? `/plugins/${encodeURIComponent(item.pluginId)}/${normalized}`
        : `/plugins/${encodeURIComponent(item.pluginId)}`;
    const target =
      ctx.projectId !== null
        ? `${baseTarget}?projectId=${encodeURIComponent(ctx.projectId)}`
        : baseTarget;
    if (onNavigate) {
      onNavigate(target);
    } else {
      getPluginHostControllers().navigateRoute?.(target);
    }
    return;
  }
  if (item.path) {
    if (onNavigate) {
      onNavigate(item.path);
    } else {
      getPluginHostControllers().navigateRoute?.(item.path);
    }
  }
}

export interface PluginSidebarSectionsProps {
  readonly placement: PluginSidebarSectionPlacement;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly className?: string;
}

export function PluginSidebarSections({
  placement,
  environmentId,
  projectId,
  threadId = null,
  className,
}: PluginSidebarSectionsProps) {
  const sections = usePluginUiRegistry((state) => state.sidebarSections);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = sections.filter((section) => {
    if (section.placement !== placement) return false;
    if (!isRegistrationActiveForContext(section, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(section.when, {
      environmentId: section.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2", className)}
      data-slot="plugin-sidebar-sections"
    >
      {visible.map((section) => {
        const props: PluginComponentProps = {
          environmentId: section.environmentId,
          projectId,
          threadId,
          pluginId: section.pluginId,
        };
        return (
          <section
            className="flex min-w-0 flex-col gap-1"
            key={`${section.environmentId}:${section.pluginId}:${section.id}`}
          >
            {section.title ? (
              <div className="flex items-center gap-1.5 px-2 text-xs font-medium text-muted-foreground">
                {section.icon ? (
                  <PluginIconGlyph className="size-3.5 shrink-0" name={section.icon} />
                ) : null}
                <span className="truncate">{section.title}</span>
              </div>
            ) : null}
            <PluginSlotGuard environmentId={section.environmentId} pluginId={section.pluginId}>
              <PluginRenderedElement component={section.render} componentProps={props} />
            </PluginSlotGuard>
          </section>
        );
      })}
    </div>
  );
}

export interface PluginSidebarNavItemsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly onNavigate?: (path: string) => void;
  readonly className?: string;
}

export function PluginSidebarNavItems({
  environmentId,
  projectId,
  threadId = null,
  onNavigate,
  className,
}: PluginSidebarNavItemsProps) {
  const navItems = usePluginUiRegistry((state) => state.sidebarNavItems);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = navItems.filter((item) => {
    if (!isRegistrationActiveForContext(item, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(item.when, {
      environmentId: item.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <SidebarMenu className={className} data-slot="plugin-sidebar-nav-items">
      {visible.map((item) => {
        const ctx: PluginUiContext = {
          environmentId: item.environmentId,
          projectId,
          threadId,
        };
        const badgeValue = safeResolveNavBadge(item.badge, ctx);
        return (
          <SidebarMenuItem key={`${item.environmentId}:${item.pluginId}:${item.id}`}>
            <SidebarMenuButton
              onClick={() => navigatePluginNavItem(item, ctx, onNavigate)}
              size="sm"
              tooltip={item.label}
            >
              <PluginIconGlyph className="size-4 shrink-0" name={item.icon} />
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              {badgeValue !== null ? (
                <Badge size="sm" variant="secondary">
                  {badgeValue}
                </Badge>
              ) : null}
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </SidebarMenu>
  );
}

export interface PluginSidebarFooterPillsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly className?: string;
}

export function PluginSidebarFooterPills({
  environmentId,
  projectId,
  threadId = null,
  className,
}: PluginSidebarFooterPillsProps) {
  const pills = usePluginUiRegistry((state) => state.sidebarFooterPills);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = pills.filter((pill) => {
    if (!isRegistrationActiveForContext(pill, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(pill.when, {
      environmentId: pill.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex flex-wrap items-center gap-1", className)}
      data-slot="plugin-sidebar-footer-pills"
    >
      {visible.map((pill) => {
        const key = `${pill.environmentId}:${pill.pluginId}:${pill.id}`;
        const ctx: PluginUiContext = {
          environmentId: pill.environmentId,
          projectId,
          threadId,
        };
        if (pill.render) {
          const props: PluginComponentProps = { ...ctx, pluginId: pill.pluginId };
          return (
            <PluginSlotGuard
              compact
              environmentId={pill.environmentId}
              key={key}
              pluginId={pill.pluginId}
            >
              <PluginRenderedElement component={pill.render} componentProps={props} />
            </PluginSlotGuard>
          );
        }
        const content = (
          <>
            {pill.icon ? <PluginIconGlyph className="size-3 shrink-0" name={pill.icon} /> : null}
            {pill.label ? <span className="truncate">{pill.label}</span> : null}
          </>
        );
        const trigger = pill.onClick ? (
          <Button onClick={() => runSafeCallback(pill.onClick, ctx)} size="xs-pill" variant="ghost">
            {content}
          </Button>
        ) : (
          <Badge size="sm" variant={toneToBadgeVariant(pill.tone)}>
            {content}
          </Badge>
        );
        return pill.tooltip ? (
          <SharedTooltipTrigger key={key} label={pill.tooltip} render={trigger} />
        ) : (
          <span className="inline-flex" key={key}>
            {trigger}
          </span>
        );
      })}
    </div>
  );
}

export interface PluginThreadBadgesProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId;
  readonly className?: string;
}

function collectDeclarativeThreadBadges(
  pluginRecords: Readonly<Record<string, ScopedPluginRecord>>,
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  threadId: ThreadId,
): ReadonlyArray<{ readonly key: string; readonly badge: PluginDeclarativeBadge }> {
  const results: Array<{ readonly key: string; readonly badge: PluginDeclarativeBadge }> = [];
  for (const record of Object.values(pluginRecords)) {
    if (environmentId !== null && record.environmentId !== environmentId) continue;
    if (!isPluginActiveForProject(record, projectId)) continue;
    for (const badge of record.declarativeBadges) {
      if (badge.targetKind === "thread" && badge.targetId === threadId) {
        results.push({
          key: `decl:${record.environmentId}:${record.id}:${badge.id}`,
          badge,
        });
      }
    }
  }
  return results;
}

export function PluginThreadBadges({
  environmentId,
  projectId,
  threadId,
  className,
}: PluginThreadBadgesProps) {
  const threadBadges = usePluginUiRegistry((state) => state.threadBadges);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const declarative = collectDeclarativeThreadBadges(
    pluginRecords,
    environmentId,
    projectId,
    threadId,
  );

  const imperative = threadBadges.filter((entry) => {
    if (!isRegistrationActiveForContext(entry, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(entry.when, {
      environmentId: entry.environmentId,
      projectId,
      threadId,
    });
  });

  if (declarative.length === 0 && imperative.length === 0) return null;

  return (
    <span
      className={cn("inline-flex flex-wrap items-center gap-1", className)}
      data-slot="plugin-thread-badges"
    >
      {declarative.map(({ key, badge }) => (
        <Badge key={key} size="sm" variant={toneToBadgeVariant(badge.tone)}>
          {badge.icon ? <PluginIconGlyph className="size-3 shrink-0" name={badge.icon} /> : null}
          <span>{badge.label}</span>
        </Badge>
      ))}
      {imperative.map((entry) => {
        const key = `${entry.environmentId}:${entry.pluginId}:${entry.id}`;
        const ctx: PluginThreadBadgeContext = {
          environmentId: entry.environmentId,
          projectId,
          threadId,
        };
        if (entry.render) {
          return (
            <PluginSlotGuard
              compact
              environmentId={entry.environmentId}
              key={key}
              pluginId={entry.pluginId}
            >
              <PluginRenderedElement
                component={entry.render}
                componentProps={{ ...ctx, pluginId: entry.pluginId }}
              />
            </PluginSlotGuard>
          );
        }
        const descriptor = safeResolveThreadBadge(entry.badge, ctx);
        if (!descriptor) return null;
        const badgeElement = (
          <Badge size="sm" variant={toneToBadgeVariant(descriptor.tone)}>
            {descriptor.icon ? (
              <PluginIconGlyph className="size-3 shrink-0" name={descriptor.icon} />
            ) : null}
            <span>{descriptor.label}</span>
          </Badge>
        );
        return descriptor.tooltip ? (
          <SharedTooltipTrigger key={key} label={descriptor.tooltip} render={badgeElement} />
        ) : (
          <span className="inline-flex" key={key}>
            {badgeElement}
          </span>
        );
      })}
    </span>
  );
}

export interface PluginChatHeaderWidgetsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly align?: "left" | "right";
  readonly className?: string;
}

export function PluginChatHeaderWidgets({
  environmentId,
  projectId,
  threadId,
  align,
  className,
}: PluginChatHeaderWidgetsProps) {
  const widgets = usePluginUiRegistry((state) => state.chatHeaderWidgets);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = widgets.filter((widget) => {
    if (align !== undefined && (widget.align ?? "right") !== align) return false;
    if (!isRegistrationActiveForContext(widget, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(widget.when, {
      environmentId: widget.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 items-center gap-1.5", className)}
      data-slot="plugin-chat-header-widgets"
    >
      {visible.map((widget) => (
        <PluginSlotGuard
          compact
          environmentId={widget.environmentId}
          key={`${widget.environmentId}:${widget.pluginId}:${widget.id}`}
          pluginId={widget.pluginId}
        >
          <PluginRenderedElement
            component={widget.render}
            componentProps={{
              environmentId: widget.environmentId,
              projectId,
              threadId,
              pluginId: widget.pluginId,
            }}
          />
        </PluginSlotGuard>
      ))}
    </div>
  );
}

export interface PluginChatBannersProps {
  readonly placement: PluginChatBannerPlacement;
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly className?: string;
}

export function PluginChatBanners({
  placement,
  environmentId,
  projectId,
  threadId,
  className,
}: PluginChatBannersProps) {
  const banners = usePluginUiRegistry((state) => state.chatBanners);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = banners.filter((banner) => {
    if (banner.placement !== placement) return false;
    if (!isRegistrationActiveForContext(banner, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(banner.when, {
      environmentId: banner.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-2", className)}
      data-placement={placement}
      data-slot="plugin-chat-banners"
    >
      {visible.map((banner) => (
        <PluginSlotGuard
          environmentId={banner.environmentId}
          key={`${banner.environmentId}:${banner.pluginId}:${banner.id}`}
          pluginId={banner.pluginId}
        >
          <PluginRenderedElement
            component={banner.render}
            componentProps={{
              environmentId: banner.environmentId,
              projectId,
              threadId,
              pluginId: banner.pluginId,
            }}
          />
        </PluginSlotGuard>
      ))}
    </div>
  );
}

export interface PluginComposerActionsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly className?: string;
}

export function PluginComposerActions({
  environmentId,
  projectId,
  threadId,
  className,
}: PluginComposerActionsProps) {
  const actions = usePluginUiRegistry((state) => state.composerActions);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = actions.filter((action) => {
    if (!isRegistrationActiveForContext(action, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(action.when, {
      environmentId: action.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div className={cn("flex items-center gap-1", className)} data-slot="plugin-composer-actions">
      {visible.map((action) => {
        const key = `${action.environmentId}:${action.pluginId}:${action.id}`;
        const ctx: PluginUiContext = {
          environmentId: action.environmentId,
          projectId,
          threadId,
        };
        if (action.render) {
          return (
            <PluginSlotGuard
              compact
              environmentId={action.environmentId}
              key={key}
              pluginId={action.pluginId}
            >
              <PluginRenderedElement
                component={action.render}
                componentProps={{ ...ctx, pluginId: action.pluginId }}
              />
            </PluginSlotGuard>
          );
        }
        const button = (
          <Button
            aria-label={action.label}
            onClick={() => runSafeCallback(action.onClick, ctx)}
            size="xs"
            variant="ghost"
          >
            {action.icon ? (
              <PluginIconGlyph className="size-3.5 shrink-0" name={action.icon} />
            ) : null}
            <span>{action.label}</span>
          </Button>
        );
        return action.tooltip ? (
          <SharedTooltipTrigger key={key} label={action.tooltip} render={button} />
        ) : (
          <span className="inline-flex" key={key}>
            {button}
          </span>
        );
      })}
    </div>
  );
}

export interface PluginRightPanelSurfaceViewProps {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly pluginId: PluginId;
  readonly surfaceId: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly onClose: () => void;
}

export function PluginRightPanelSurfaceView({
  environmentId,
  projectId,
  threadId,
  pluginId,
  surfaceId,
  params,
  onClose,
}: PluginRightPanelSurfaceViewProps) {
  const surfaces = usePluginUiRegistry((state) => state.rightPanelSurfaces);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const surface = surfaces.find(
    (candidate) =>
      candidate.environmentId === environmentId &&
      candidate.pluginId === pluginId &&
      candidate.surfaceId === surfaceId &&
      isRegistrationActiveForContext(candidate, pluginRecords, environmentId, projectId),
  );

  if (!surface) {
    return (
      <Empty size="compact">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <PuzzleIcon />
          </EmptyMedia>
          <EmptyTitle>
            <T>Plugin panel unavailable</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>This plugin surface is inactive or no longer registered for the current project.</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button onClick={onClose} size="sm" variant="outline">
            <T>Close panel</T>
          </Button>
        </EmptyContent>
      </Empty>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-slot="plugin-right-panel-surface">
      <PluginSlotGuard environmentId={surface.environmentId} pluginId={surface.pluginId}>
        <PluginRenderedElement
          component={surface.render}
          componentProps={{
            environmentId: surface.environmentId,
            projectId,
            threadId,
            pluginId: surface.pluginId,
            surfaceId: surface.surfaceId,
            ...(params === undefined ? {} : { params }),
            onClose,
          }}
        />
      </PluginSlotGuard>
    </div>
  );
}

export interface PluginThreadDetailsBlocksProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly gitCwd?: string | null;
  readonly className?: string;
}

export function PluginThreadDetailsBlocks({
  environmentId,
  projectId,
  threadId,
  gitCwd = null,
  className,
}: PluginThreadDetailsBlocksProps) {
  const blocks = usePluginUiRegistry((state) => state.threadDetailsBlocks);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = blocks.filter((block) => {
    if (!isRegistrationActiveForContext(block, pluginRecords, environmentId, projectId)) {
      return false;
    }
    const ctx: PluginThreadDetailsContext = {
      environmentId: block.environmentId,
      projectId,
      threadId,
      gitCwd,
    };
    return safeEvaluateWhen(block.when, ctx);
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-3", className)}
      data-slot="plugin-thread-details-blocks"
    >
      {visible.map((block) => (
        <section
          className="flex min-w-0 flex-col gap-1.5"
          key={`${block.environmentId}:${block.pluginId}:${block.id}`}
        >
          {block.title ? (
            <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
              {block.icon ? (
                <PluginIconGlyph className="size-3.5 shrink-0" name={block.icon} />
              ) : null}
              <span className="truncate">{block.title}</span>
            </div>
          ) : null}
          <PluginSlotGuard environmentId={block.environmentId} pluginId={block.pluginId}>
            <PluginRenderedElement
              component={block.render}
              componentProps={{
                environmentId: block.environmentId,
                projectId,
                threadId,
                pluginId: block.pluginId,
                gitCwd,
              }}
            />
          </PluginSlotGuard>
        </section>
      ))}
    </div>
  );
}

export interface PluginGlobalHostsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
}

export function PluginGlobalHosts({ environmentId, projectId, threadId }: PluginGlobalHostsProps) {
  const globalHosts = usePluginUiRegistry((state) => state.globalHosts);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const activeModalView = usePluginUiRegistry((state) => state.activeModalView);
  const setActiveModalView = usePluginUiRegistry((state) => state.setActiveModalView);

  const visible = globalHosts.filter((host) => {
    if (!isRegistrationActiveForContext(host, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(host.when, {
      environmentId: host.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0 && activeModalView === null) return null;

  return (
    <>
      {visible.map((host) => (
        <PluginSlotGuard
          compact
          environmentId={host.environmentId}
          key={`${host.environmentId}:${host.pluginId}:${host.id}`}
          pluginId={host.pluginId}
        >
          <PluginRenderedElement
            component={host.render}
            componentProps={{
              environmentId: host.environmentId,
              projectId,
              threadId,
              pluginId: host.pluginId,
            }}
          />
        </PluginSlotGuard>
      ))}
      {activeModalView ? (
        <PluginCustomViewHost
          environmentId={activeModalView.environmentId ?? environmentId}
          modal
          onClose={() => setActiveModalView(null)}
          params={activeModalView.params}
          pluginId={activeModalView.pluginId}
          projectId={projectId}
          threadId={threadId}
          viewPath={activeModalView.viewPath}
        />
      ) : null}
    </>
  );
}

export interface PluginBrowserSettingsSectionsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly className?: string;
}

export function PluginBrowserSettingsSections({
  environmentId,
  projectId,
  threadId = null,
  className,
}: PluginBrowserSettingsSectionsProps) {
  const sections = usePluginUiRegistry((state) => state.browserSettingsSections);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = sections.filter((section) => {
    if (!isRegistrationActiveForContext(section, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(section.when, {
      environmentId: section.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-4", className)}
      data-slot="plugin-browser-settings-sections"
    >
      {visible.map((section) => (
        <section
          className="flex min-w-0 flex-col gap-2"
          key={`${section.environmentId}:${section.pluginId}:${section.id}`}
        >
          {section.title || section.description ? (
            <div className="flex flex-col gap-0.5">
              {section.title ? (
                <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                  {section.icon ? (
                    <PluginIconGlyph className="size-4 shrink-0" name={section.icon} />
                  ) : null}
                  <span>{section.title}</span>
                </h3>
              ) : null}
              {section.description ? (
                <p className="text-xs text-muted-foreground">{section.description}</p>
              ) : null}
            </div>
          ) : null}
          <PluginSlotGuard environmentId={section.environmentId} pluginId={section.pluginId}>
            <PluginRenderedElement
              component={section.render}
              componentProps={{
                environmentId: section.environmentId,
                projectId,
                threadId,
                pluginId: section.pluginId,
              }}
            />
          </PluginSlotGuard>
        </section>
      ))}
    </div>
  );
}

export interface PluginBrowserToolbarActionsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly url?: string | null;
  readonly tabId?: string | null;
  readonly className?: string;
}

export function PluginBrowserToolbarActions({
  environmentId,
  projectId,
  threadId = null,
  url = null,
  tabId = null,
  className,
}: PluginBrowserToolbarActionsProps) {
  const actions = usePluginUiRegistry((state) => state.browserToolbarActions);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = actions.filter((action) => {
    if (!isRegistrationActiveForContext(action, pluginRecords, environmentId, projectId)) {
      return false;
    }
    const ctx: PluginBrowserToolbarContext = {
      environmentId: action.environmentId,
      projectId,
      threadId,
      url,
      tabId,
    };
    return safeEvaluateWhen(action.when, ctx);
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex items-center gap-1", className)}
      data-slot="plugin-browser-toolbar-actions"
    >
      {visible.map((action) => {
        const key = `${action.environmentId}:${action.pluginId}:${action.id}`;
        const ctx: PluginBrowserToolbarContext = {
          environmentId: action.environmentId,
          projectId,
          threadId,
          url,
          tabId,
        };
        if (action.render) {
          return (
            <PluginSlotGuard
              compact
              environmentId={action.environmentId}
              key={key}
              pluginId={action.pluginId}
            >
              <PluginRenderedElement
                component={action.render}
                componentProps={{ ...ctx, pluginId: action.pluginId }}
              />
            </PluginSlotGuard>
          );
        }
        const button = (
          <Button
            aria-label={action.label}
            onClick={() => runSafeCallback(action.onClick, ctx)}
            size={action.icon ? "icon-xs" : "xs"}
            variant="ghost"
          >
            {action.icon ? (
              <PluginIconGlyph className="size-3.5 shrink-0" name={action.icon} />
            ) : (
              <span>{action.label}</span>
            )}
          </Button>
        );
        return (
          <SharedTooltipTrigger key={key} label={action.tooltip ?? action.label} render={button} />
        );
      })}
    </div>
  );
}

export interface PluginProjectSettingsSectionsProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId;
  readonly threadId?: ThreadId | null;
  readonly className?: string;
}

export function PluginProjectSettingsSections({
  environmentId,
  projectId,
  threadId = null,
  className,
}: PluginProjectSettingsSectionsProps) {
  const sections = usePluginUiRegistry((state) => state.projectSettingsSections);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);

  const visible = sections.filter((section) => {
    if (!isRegistrationActiveForContext(section, pluginRecords, environmentId, projectId)) {
      return false;
    }
    return safeEvaluateWhen(section.when, {
      environmentId: section.environmentId,
      projectId,
      threadId,
    });
  });

  if (visible.length === 0) return null;

  return (
    <div
      className={cn("flex min-w-0 flex-col gap-4", className)}
      data-slot="plugin-project-settings-sections"
    >
      {visible.map((section) => {
        const record = readPluginRecord(pluginRecords, section.environmentId, section.pluginId);
        return (
          <section
            className="flex min-w-0 flex-col gap-2"
            key={`${section.environmentId}:${section.pluginId}:${section.id}`}
          >
            {section.title || section.description ? (
              <div className="flex flex-col gap-0.5">
                {section.title ? (
                  <h3 className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                    {section.icon ? (
                      <PluginIconGlyph className="size-4 shrink-0" name={section.icon} />
                    ) : null}
                    <span>{section.title}</span>
                    {record ? (
                      <Badge size="sm" variant="secondary">
                        {record.manifest.name}
                      </Badge>
                    ) : null}
                  </h3>
                ) : null}
                {section.description ? (
                  <p className="text-xs text-muted-foreground">{section.description}</p>
                ) : null}
              </div>
            ) : null}
            <PluginSlotGuard environmentId={section.environmentId} pluginId={section.pluginId}>
              <PluginRenderedElement
                component={section.render}
                componentProps={{
                  environmentId: section.environmentId,
                  projectId,
                  threadId,
                  pluginId: section.pluginId,
                }}
              />
            </PluginSlotGuard>
          </section>
        );
      })}
    </div>
  );
}

export interface PluginCustomViewHostProps {
  readonly pluginId: PluginId;
  readonly viewPath: string;
  readonly modal?: boolean;
  readonly environmentId?: EnvironmentId | null;
  readonly projectId?: ProjectId | null;
  readonly threadId?: ThreadId | null;
  readonly params?: Readonly<Record<string, string>> | undefined;
  readonly onClose?: (() => void) | undefined;
}

export function PluginCustomViewHost({
  pluginId,
  viewPath,
  modal = false,
  environmentId = null,
  projectId = null,
  threadId = null,
  params,
  onClose,
}: PluginCustomViewHostProps) {
  const views = usePluginUiRegistry((state) => state.views);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const normalizedPath = normalizePluginViewPath(viewPath);
  const effectiveProjectId = resolvePluginViewProjectId(
    pluginRecords,
    environmentId,
    pluginId,
    projectId,
    params?.projectId,
  );

  const view = views.find((candidate) => {
    if (candidate.pluginId !== pluginId) return false;
    if (normalizePluginViewPath(candidate.path) !== normalizedPath) return false;
    if (
      !isRegistrationActiveForContext(candidate, pluginRecords, environmentId, effectiveProjectId)
    ) {
      return false;
    }
    return safeEvaluateWhen(candidate.when, {
      environmentId: candidate.environmentId,
      projectId: effectiveProjectId,
      threadId,
    });
  });

  const body = view ? (
    <PluginSlotGuard environmentId={view.environmentId} pluginId={view.pluginId}>
      <PluginRenderedElement
        component={view.render}
        componentProps={{
          environmentId: view.environmentId,
          projectId: effectiveProjectId,
          threadId,
          pluginId: view.pluginId,
          viewPath: normalizedPath,
          ...(params === undefined ? {} : { params }),
          ...(onClose === undefined ? {} : { onClose }),
        }}
      />
    </PluginSlotGuard>
  ) : (
    <Empty size="compact">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <PuzzleIcon />
        </EmptyMedia>
        <EmptyTitle>
          <T>Plugin view unavailable</T>
        </EmptyTitle>
        <EmptyDescription>
          <T>This plugin view is not currently active for the selected project.</T>
        </EmptyDescription>
      </EmptyHeader>
      {onClose ? (
        <EmptyContent>
          <Button onClick={onClose} size="sm" variant="outline">
            <T>Close</T>
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  );

  if (modal) {
    return (
      <Dialog
        onOpenChange={(open) => {
          if (!open) onClose?.();
        }}
        open
      >
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{view ? view.title : <T>Plugin view</T>}</DialogTitle>
          </DialogHeader>
          <DialogPanel>{body}</DialogPanel>
        </DialogPopup>
      </Dialog>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col" data-slot="plugin-custom-view-host">
      {body}
    </div>
  );
}
