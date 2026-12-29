import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { AMBLY_TAB_GROUP_TITLE } from "@t3tools/contracts/browserExtension";
import { useAtomValue } from "@effect/atom-react";
import { msg, part, plural, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, EyeIcon, EyeOffIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { browserExtensionEnvironment } from "../../state/browserExtension";
import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { useEnvironmentQuery } from "../../state/query";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const HIDDEN_CODE = "•".repeat(16);

export function HeliumExtensionSettings() {
  const environmentId = useAtomValue(localEnvironmentIdAtom);
  if (!isElectron || environmentId === null) return null;
  return <HeliumExtensionForm key={environmentId} environmentId={environmentId} />;
}

function HeliumExtensionForm({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const setting = useSearchableSetting();
  const canWrite = useAtomValue(
    browserExtensionEnvironment.pairingCode.permissionAtom(environmentId),
  );
  // Status is read on mount and after each action; the code itself is only fetched on an explicit action.
  const { data, refresh } = useEnvironmentQuery(
    browserExtensionEnvironment.status({ environmentId, input: {} }),
    m,
  );
  const fetchCode = useAtomCommand(browserExtensionEnvironment.pairingCode, {
    reportFailure: true,
  });
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "pairing code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the pairing code."),
      failureMessage: msg("Failed to copy the pairing code to the clipboard."),
    },
  });
  const [code, setCode] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const request = async (rotate: boolean) => {
    if (!canWrite || busy) return null;
    setBusy(true);
    const result = await fetchCode({ environmentId, input: { rotate } });
    setBusy(false);
    refresh();
    return result._tag === "Success" ? result.value.code : null;
  };

  const handleToggleReveal = async () => {
    if (code !== null) {
      setCode(null);
      return;
    }
    setCode(await request(false));
  };

  const handleCopy = async () => {
    const value = code ?? (await request(false));
    if (value !== null) copyToClipboard(value, undefined);
  };

  const handleNewCode = async () => {
    const value = await request(true);
    setCode(value !== null && code !== null ? value : null);
  };

  if (data === null) return null;

  const status = !data.paired
    ? gt`Not paired yet`
    : data.connected
      ? gt`Connected, ${plural(
          { count: data.tabCount },
          {
            one: part`${{ count: data.tabCount }} tab shared`,
            other: part`${{ count: data.tabCount }} tabs shared`,
          },
        )}`
      : gt`Not connected`;

  return (
    <SettingsSection id="helium-extension" title={gt`Helium extension`}>
      <SettingsRow
        {...setting("helium-extension")}
        title={gt`Pairing code`}
        description={gt`Agents can use the tabs you put in a tab group named "${{ groupName: AMBLY_TAB_GROUP_TITLE }}" in Helium.`}
        status={status}
        control={
          <div className="flex items-center gap-2">
            <code className="font-mono text-xs break-all select-all">{code ?? HIDDEN_CODE}</code>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!canWrite || busy}
              aria-label={gt`Copy pairing code`}
              onClick={() => void handleCopy()}
            >
              {isCopied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              disabled={!canWrite || busy}
              aria-label={code === null ? gt`Show pairing code` : gt`Hide pairing code`}
              onClick={() => void handleToggleReveal()}
            >
              {code === null ? (
                <EyeIcon className="size-3.5" />
              ) : (
                <EyeOffIcon className="size-3.5" />
              )}
            </Button>
          </div>
        }
      >
        <div className="flex flex-wrap items-center gap-2 pt-2">
          <Button
            size="sm"
            variant="outline"
            disabled={!canWrite || busy}
            onClick={() => void handleNewCode()}
          >
            <T>New code</T>
          </Button>
          <span className="text-xs text-muted-foreground">
            <T>A new code disconnects the extension until you paste the new code into it.</T>
          </span>
        </div>
      </SettingsRow>
    </SettingsSection>
  );
}
