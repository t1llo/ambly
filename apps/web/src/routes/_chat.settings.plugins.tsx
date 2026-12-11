import { Outlet, createFileRoute, useMatches } from "@tanstack/react-router";
import { PluginsSettings } from "../components/settings/PluginsSettings";

function PluginsSettingsRoute() {
  const hasPluginChild = useMatches({
    select: (matches) =>
      matches.some((match) => {
        const routeId: string = match.routeId;
        return routeId === "/_chat/settings/plugins/$pluginId";
      }),
  });
  return hasPluginChild ? <Outlet /> : <PluginsSettings />;
}

export const Route = createFileRoute("/_chat/settings/plugins")({
  component: PluginsSettingsRoute,
});
