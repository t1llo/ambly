import type { PluginId } from "@t3tools/contracts/plugins";
import { T, Var } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { Component, type ReactNode } from "react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../components/ui/alert";
import { Button } from "../components/ui/button";

export interface PluginErrorBoundaryProps {
  readonly pluginId: PluginId | string;
  readonly pluginName?: string | undefined;
  readonly resetKey?: unknown;
  readonly compact?: boolean | undefined;
  readonly onReload?: (() => void) | undefined;
  readonly onDisable?: (() => void) | undefined;
  readonly children: ReactNode;
}

interface PluginErrorBoundaryState {
  readonly failed: boolean;
  readonly errorMessage: string | null;
  readonly resetKey: unknown;
}

function PluginErrorFallback({
  displayName,
  errorMessage,
  compact,
  onRetry,
  onReload,
  onDisable,
}: {
  readonly displayName: string;
  readonly errorMessage: string | null;
  readonly compact: boolean;
  readonly onRetry: () => void;
  readonly onReload?: (() => void) | undefined;
  readonly onDisable?: (() => void) | undefined;
}) {
  if (compact) {
    return (
      <Alert size="compact" variant="error">
        <TriangleAlertIcon />
        <AlertTitle>
          <T>
            Plugin <Var>{displayName}</Var> failed to render.
          </T>
        </AlertTitle>
        <AlertAction>
          <Button onClick={onRetry} size="xs" variant="outline">
            <T>Retry</T>
          </Button>
          {onReload ? (
            <Button onClick={onReload} size="xs" variant="outline">
              <T>Reload</T>
            </Button>
          ) : null}
          {onDisable ? (
            <Button onClick={onDisable} size="xs" variant="destructive-outline">
              <T>Disable</T>
            </Button>
          ) : null}
        </AlertAction>
      </Alert>
    );
  }

  return (
    <Alert variant="error">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>
          Plugin <Var>{displayName}</Var> encountered an error
        </T>
      </AlertTitle>
      <AlertDescription>
        {errorMessage ? (
          <span className="break-words text-xs">{errorMessage}</span>
        ) : (
          <T>An unexpected error occurred while rendering this plugin surface.</T>
        )}
      </AlertDescription>
      <AlertAction>
        <Button onClick={onRetry} size="xs" variant="outline">
          <T>Retry</T>
        </Button>
        {onReload ? (
          <Button onClick={onReload} size="xs" variant="outline">
            <T>Reload</T>
          </Button>
        ) : null}
        {onDisable ? (
          <Button onClick={onDisable} size="xs" variant="destructive-outline">
            <T>Disable</T>
          </Button>
        ) : null}
      </AlertAction>
    </Alert>
  );
}

export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  override state: PluginErrorBoundaryState = {
    failed: false,
    errorMessage: null,
    resetKey: this.props.resetKey,
  };

  static getDerivedStateFromProps(
    props: PluginErrorBoundaryProps,
    state: PluginErrorBoundaryState,
  ): Partial<PluginErrorBoundaryState> | null {
    if (!Object.is(props.resetKey, state.resetKey)) {
      return {
        failed: false,
        errorMessage: null,
        resetKey: props.resetKey,
      };
    }
    return null;
  }

  static getDerivedStateFromError(error: unknown): Partial<PluginErrorBoundaryState> {
    const message = error instanceof Error ? error.message : String(error);
    return {
      failed: true,
      errorMessage: message.trim().length > 0 ? message : null,
    };
  }

  override componentDidCatch(error: unknown) {
    console.error(`[plugins] render failure in plugin "${this.props.pluginId}"`, error);
  }

  private readonly handleRetry = () => {
    this.setState({ failed: false, errorMessage: null });
  };

  override render() {
    if (!this.state.failed) {
      return this.props.children;
    }
    return (
      <PluginErrorFallback
        compact={this.props.compact === true}
        displayName={this.props.pluginName ?? this.props.pluginId}
        errorMessage={this.state.errorMessage}
        onDisable={this.props.onDisable}
        onReload={this.props.onReload}
        onRetry={this.handleRetry}
      />
    );
  }
}
