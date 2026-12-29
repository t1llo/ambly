import {
  AuthDiagnosticsReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts/auth";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { clearPendingUsage, setFeatureUsageEnabled } from "../../lib/featureUsage";
import { useServerConfigs } from "../../state/entities";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { featureUsageEnvironment } from "../../state/featureUsage";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useSearchableSetting } from "./settingsSearch";

export function FeatureUsageSettings() {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const scope = useOptionalSettingsScope();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  const environmentId =
    scope?.environment?.environmentId ?? localEnvironmentId ?? primaryEnvironmentId;

  const canRead = useEnvironmentScope(environmentId, AuthDiagnosticsReadScope);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const serverConfigs = useServerConfigs();
  const serverConfig = environmentId === null ? null : (serverConfigs.get(environmentId) ?? null);

  const { data, error, isPending, refresh } = useEnvironmentQuery(
    environmentId === null || !canRead
      ? null
      : featureUsageEnvironment.status({ environmentId, input: {} }),
    m,
  );
  const updateUsage = useAtomCommand(featureUsageEnvironment.update, {
    reportFailure: false,
  });
  const openInEditor = useAtomCommand(shellEnvironment.openInEditor, {
    reportFailure: false,
  });

  const [isUpdating, setIsUpdating] = useState(false);
  const [showPath, setShowPath] = useState(false);

  // Older servers without the fork RPC fail the status query; hide quietly instead of breaking Settings.
  if (environmentId === null || !canRead || (error !== null && data === null)) {
    return null;
  }

  const enabled = data?.enabled ?? true;
  const canRevealInFileManager =
    isElectron &&
    environmentId === localEnvironmentId &&
    canOperate &&
    serverConfig?.shellRevealInFileManager === true &&
    serverConfig.availableEditors.includes("file-manager");

  const handleToggle = (checked: boolean) => {
    if (!canWrite || isUpdating) return;
    setIsUpdating(true);
    void updateUsage({ environmentId, input: { enabled: checked } }).then((result) => {
      setIsUpdating(false);
      if (result._tag === "Success") {
        setFeatureUsageEnabled(result.value.enabled);
        refresh();
      }
    });
  };

  const handleReset = () => {
    if (!canWrite || isUpdating) return;
    setIsUpdating(true);
    clearPendingUsage();
    void updateUsage({ environmentId, input: { reset: true } }).then((result) => {
      setIsUpdating(false);
      if (result._tag === "Success") {
        refresh();
        toastManager.add({
          type: "success",
          title: gt`Feature usage counts reset`,
        });
      }
    });
  };

  const handleShowFile = () => {
    if (data === null) return;
    if (!canRevealInFileManager) {
      setShowPath((current) => !current);
      return;
    }
    void openInEditor({
      environmentId,
      input: { cwd: data.usagePath, editor: "file-manager", reveal: true },
    }).then((result) => {
      if (result._tag === "Failure") {
        setShowPath(true);
      }
    });
  };

  return (
    <SettingsSection id="feature-usage" title={gt`Feature usage`}>
      <SettingsRow
        {...setting("feature-usage-local")}
        description={
          <T>
            Keep a local count of which features you use on this machine. Nothing is ever sent
            anywhere.
          </T>
        }
        control={
          <Switch
            checked={enabled}
            disabled={!canWrite || isPending || isUpdating || data === null}
            onCheckedChange={(checked) => handleToggle(Boolean(checked))}
            aria-label={gt`Count feature usage locally`}
          />
        }
      >
        <div className="flex flex-col gap-2 pt-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={isPending || data === null}
              onClick={handleShowFile}
            >
              <T>Show file</T>
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={!canWrite || isPending || isUpdating || data === null}
              onClick={handleReset}
            >
              <T>Reset counts</T>
            </Button>
          </div>
          {showPath && data !== null ? (
            <div className="flex flex-col gap-1 text-xs text-muted-foreground">
              <code className="select-all break-all">{data.usagePath}</code>
              <code className="select-all break-all">{data.catalogPath}</code>
            </div>
          ) : null}
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
