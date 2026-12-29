import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { PluginId } from "@t3tools/contracts/plugins";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { createElement } from "react";

import { SidebarInset } from "../components/ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { useComposerDraftStore } from "../composerDraftStore";
import { isElectron } from "../env";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { workspaceAreaProps } from "../lib/workspaceFocus";
import { getPluginIcon } from "../plugins/pluginHostBridge";
import { PluginCustomViewHost } from "../plugins/PluginSlots";
import {
  isRegistrationActiveForContext,
  normalizePluginViewPath,
  pluginRecordKey,
  resolvePluginViewProjectId,
  usePluginUiRegistry,
} from "../plugins/pluginUiRegistry";
import { useQuietThreadShell } from "../state/entities";
import { usePrimaryEnvironmentId } from "../state/environments";
import { resolveActiveThreadRouteRef } from "../threadRoutes";

function parseSearchStringParams(searchStr: string): Record<string, string> {
  const params: Record<string, string> = {};
  if (!searchStr) return params;
  const search = new URLSearchParams(searchStr);
  for (const [key, value] of search.entries()) {
    params[key] = value;
  }
  return params;
}

function PluginHeaderIcon({ name }: { readonly name: string | undefined }) {
  const Icon = getPluginIcon(name);
  return createElement(Icon, { "aria-hidden": true, className: "size-4 shrink-0" });
}

function PluginWorkspaceViewRoute() {
  const gt = useGT();
  const params = Route.useParams();
  const searchStr = useLocation({ select: (location) => location.searchStr });
  const search = parseSearchStringParams(searchStr);
  const pluginId = PluginId.make(params.pluginId);
  const viewPath = params._splat ?? "";
  const normalizedPath = normalizePluginViewPath(viewPath);

  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { shownTarget } = useShownThreadRouteTarget();
  const routeDraftThread = useComposerDraftStore((store) =>
    shownTarget?.kind === "draft" ? store.getDraftSession(shownTarget.draftId) : null,
  );
  const routeDraftRedirect = useComposerDraftStore((store) =>
    shownTarget?.kind === "draft" ? store.getPromotedDraftRedirect(shownTarget.draftId) : null,
  );
  const routeThreadRef = resolveActiveThreadRouteRef(
    shownTarget,
    routeDraftThread,
    routeDraftRedirect,
  );
  const activePanelThreadRef =
    routeThreadRef ??
    (routeDraftThread
      ? scopeThreadRef(routeDraftThread.environmentId, routeDraftThread.threadId)
      : null);
  const activeThread = useQuietThreadShell(routeThreadRef);
  const environmentId = activePanelThreadRef?.environmentId ?? primaryEnvironmentId;
  const projectId = activeThread?.projectId ?? routeDraftThread?.projectId ?? null;
  const threadId = activePanelThreadRef?.threadId ?? null;

  const views = usePluginUiRegistry((state) => state.views);
  const pluginRecords = usePluginUiRegistry((state) => state.pluginRecords);
  const effectiveProjectId = resolvePluginViewProjectId(
    pluginRecords,
    environmentId,
    pluginId,
    projectId,
    search.projectId,
  );
  const activeView = views.find(
    (candidate) =>
      candidate.pluginId === pluginId &&
      normalizePluginViewPath(candidate.path) === normalizedPath &&
      isRegistrationActiveForContext(candidate, pluginRecords, environmentId, effectiveProjectId),
  );
  const resolvedEnvironmentId = activeView?.environmentId ?? environmentId;
  const pluginRecord =
    resolvedEnvironmentId !== null
      ? pluginRecords[pluginRecordKey(resolvedEnvironmentId, pluginId)]
      : undefined;
  const pluginName = pluginRecord?.manifest.name ?? pluginId;
  const viewTitle = activeView?.title ?? gt`Plugin view`;
  const showSeparateViewTitle = activeView !== undefined && activeView.title !== pluginName;

  return (
    <SidebarInset
      {...workspaceAreaProps("plugin-view", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <WorkspaceBreadcrumb ariaLabel={gt`Plugin view breadcrumb`} className="flex-1">
            <WorkspaceBreadcrumbItem current={!showSeparateViewTitle}>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <PluginHeaderIcon name={activeView?.icon} />
                {showSeparateViewTitle ? (
                  <WorkspaceBreadcrumbText>{pluginName}</WorkspaceBreadcrumbText>
                ) : (
                  <h1 className="truncate">{activeView?.title ?? pluginName}</h1>
                )}
              </span>
            </WorkspaceBreadcrumbItem>
            {showSeparateViewTitle ? (
              <>
                <WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                </WorkspaceBreadcrumbSeparator>
                <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                  <h1 className="truncate">{viewTitle}</h1>
                </WorkspaceBreadcrumbItem>
              </>
            ) : null}
          </WorkspaceBreadcrumb>
        </WorkspacePageHeader>
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          <PluginCustomViewHost
            environmentId={environmentId}
            params={search}
            pluginId={pluginId}
            projectId={effectiveProjectId}
            threadId={threadId}
            viewPath={viewPath}
          />
        </div>
      </div>
    </SidebarInset>
  );
}

export const Route = createFileRoute("/_chat/plugins/$pluginId/$")({
  component: PluginWorkspaceViewRoute,
});
