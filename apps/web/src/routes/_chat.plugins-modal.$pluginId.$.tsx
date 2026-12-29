import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { PluginId } from "@t3tools/contracts/plugins";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { createElement } from "react";

import { AppRouteModal, AppRouteModalClose } from "../components/AppRouteModal";
import { useCloseAppModal } from "../components/sidebar/mainAppLocation";
import { useComposerDraftStore } from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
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

function PluginModalHeaderIcon({ name }: { readonly name: string | undefined }) {
  const Icon = getPluginIcon(name);
  return createElement(Icon, { "aria-hidden": true, className: "size-4 shrink-0" });
}

function PluginModalViewRoute() {
  const gt = useGT();
  const closeAppModal = useCloseAppModal();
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
  const modalTitle = activeView?.title ?? pluginRecord?.manifest.name ?? gt`Plugin view`;

  return (
    <AppRouteModal label={modalTitle}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b ps-5 pe-2">
          <div className="flex min-w-0 items-center gap-2">
            <PluginModalHeaderIcon name={activeView?.icon} />
            <h1 className="truncate text-sm font-medium text-foreground">{modalTitle}</h1>
          </div>
          <AppRouteModalClose />
        </header>
        {/* AppRouteModal owns the dialog shell, so PluginCustomViewHost renders inline inside it. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
          <PluginCustomViewHost
            environmentId={environmentId}
            onClose={() => void closeAppModal()}
            params={search}
            pluginId={pluginId}
            projectId={effectiveProjectId}
            threadId={threadId}
            viewPath={viewPath}
          />
        </div>
      </div>
    </AppRouteModal>
  );
}

export const Route = createFileRoute("/_chat/plugins-modal/$pluginId/$")({
  component: PluginModalViewRoute,
});
