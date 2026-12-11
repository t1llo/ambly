import { createFileRoute } from "@tanstack/react-router";
import { PluginDetailSettingsPage } from "../components/settings/PluginsSettings";

function PluginDetailSettingsRoute() {
  const { pluginId } = Route.useParams();
  return <PluginDetailSettingsPage pluginId={pluginId} />;
}

export const Route = createFileRoute("/_chat/settings/plugins/$pluginId")({
  component: PluginDetailSettingsRoute,
});
