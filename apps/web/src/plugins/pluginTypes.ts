import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  PluginEventMessage,
  PluginId,
  PluginManifest,
  PluginRecord,
} from "@t3tools/contracts/plugins";
import type { ComponentType, ReactNode, SVGProps } from "react";
import type * as React from "react";
import type * as ReactDOM from "react-dom";
import type * as jsxRuntime from "react/jsx-runtime";

import type { BrowserDefaults } from "../browser/browserDefaults";
import type { CommandPaletteOpenDetail } from "../commandPaletteBus";
import type { Badge } from "../components/ui/badge";
import type { Button } from "../components/ui/button";
import type { Input } from "../components/ui/input";
import type { ScrollArea } from "../components/ui/scroll-area";
import type { Separator } from "../components/ui/separator";
import type { Spinner } from "../components/ui/spinner";
import type { Switch } from "../components/ui/switch";
import type { Textarea } from "../components/ui/textarea";
import type { cn } from "../lib/utils";

export type PluginDispose = () => void;

export type PluginTone = "neutral" | "info" | "success" | "warning" | "danger";

export type PluginSidebarSectionPlacement = "top" | "above-projects" | "below-projects" | "bottom";

export type PluginChatBannerPlacement = "timeline" | "composer";

export type PluginIconComponent = ComponentType<
  SVGProps<SVGSVGElement> & { size?: string | number }
>;

export interface PluginIconLookup {
  (name: string): PluginIconComponent;
  readonly get: (name: string) => PluginIconComponent;
  readonly names: ReadonlyArray<string>;
}

export interface PluginToastOptions {
  readonly id?: string;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly type?: "info" | "success" | "warning" | "error" | "loading";
  readonly timeout?: number;
}

export interface PluginToastApi {
  readonly add: (options: PluginToastOptions) => string;
  readonly info: (title: ReactNode, description?: ReactNode) => string;
  readonly success: (title: ReactNode, description?: ReactNode) => string;
  readonly warning: (title: ReactNode, description?: ReactNode) => string;
  readonly error: (title: ReactNode, description?: ReactNode) => string;
}

export interface AmblyPluginUiKit {
  readonly Button: typeof Button;
  readonly Badge: typeof Badge;
  readonly Input: typeof Input;
  readonly Textarea: typeof Textarea;
  readonly Switch: typeof Switch;
  readonly Spinner: typeof Spinner;
  readonly Separator: typeof Separator;
  readonly ScrollArea: typeof ScrollArea;
  readonly cn: typeof cn;
}

export interface ScopedPluginRecord extends PluginRecord {
  readonly environmentId: EnvironmentId;
}

export interface PluginRegistrationBase {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly order?: number;
}

export type PluginRegistrationInput<T extends PluginRegistrationBase> = Omit<
  T,
  "environmentId" | "pluginId" | "id"
> & {
  readonly id?: string;
};

export interface PluginUiContext {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
}

export interface PluginComponentProps extends PluginUiContext {
  readonly pluginId: PluginId;
}

export interface PluginBadgeDescriptor {
  readonly label: string;
  readonly tone?: PluginTone;
  readonly icon?: string;
  readonly tooltip?: string;
}

export interface PluginThreadBadgeContext extends PluginUiContext {
  readonly threadId: ThreadId;
}

export interface PluginThreadBadgeProps extends PluginComponentProps {
  readonly threadId: ThreadId;
}

export interface PluginContextActionContext extends PluginUiContext {
  readonly targetId?: string;
  readonly messageId?: string;
  readonly data?: unknown;
}

export interface PluginRightPanelSurfaceProps extends PluginComponentProps {
  readonly surfaceId: string;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly onClose: () => void;
}

export interface PluginThreadDetailsContext extends PluginUiContext {
  readonly gitCwd?: string | null;
}

export interface PluginThreadDetailsProps extends PluginComponentProps {
  readonly gitCwd?: string | null;
}

export interface PluginSlashCommandContext extends PluginUiContext {
  readonly args: string;
  readonly rawInput: string;
  readonly insertText?: (text: string) => void;
  readonly sendMessage?: (text: string) => Promise<void>;
}

export interface PluginMessageActionContext extends PluginUiContext {
  readonly messageId: string;
  readonly role: "user" | "assistant" | "system";
  readonly text: string;
}

export interface PluginToolRendererProps extends PluginComponentProps {
  readonly toolName?: string | null;
  readonly itemType?: string | null;
  readonly item: unknown;
  readonly fallback?: ReactNode;
}

export interface PluginSubagentContext extends PluginUiContext {
  readonly subagentId: string;
  readonly childThreadId?: ThreadId | null;
  readonly role?: string | null;
  readonly status?: string | null;
}

export interface PluginSubagentDecoratorProps extends PluginComponentProps {
  readonly subagentId: string;
  readonly childThreadId?: ThreadId | null;
  readonly role?: string | null;
  readonly status?: string | null;
}

export interface PluginViewProps extends PluginComponentProps {
  readonly viewPath: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly onClose?: () => void;
}

export interface PluginBrowserToolbarContext extends PluginUiContext {
  readonly url?: string | null;
  readonly tabId?: string | null;
}

export interface PluginBrowserToolbarProps extends PluginComponentProps {
  readonly url?: string | null;
  readonly tabId?: string | null;
}

export interface PluginSettingsPageProps extends PluginComponentProps {
  readonly record: PluginRecord;
  readonly updateSettings: (settings: Record<string, unknown>) => Promise<void>;
}

export interface PluginProjectSettingsProps extends PluginComponentProps {
  readonly projectId: ProjectId;
}

export interface PluginSidebarSectionReg extends PluginRegistrationBase {
  readonly placement: PluginSidebarSectionPlacement;
  readonly title?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps>;
}

export interface PluginSidebarOverrideReg extends PluginRegistrationBase {
  readonly priority?: number;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps & { readonly defaultSidebar: ReactNode }>;
}

export interface PluginSidebarNavItemReg extends PluginRegistrationBase {
  readonly label: string;
  readonly icon?: string;
  readonly badge?: string | number | ((ctx: PluginUiContext) => string | number | null | undefined);
  readonly path?: string;
  readonly viewPath?: string;
  readonly onClick?: (ctx: PluginUiContext) => void | Promise<void>;
  readonly when?: (ctx: PluginUiContext) => boolean;
}

export interface PluginSidebarFooterPillReg extends PluginRegistrationBase {
  readonly label?: string;
  readonly tooltip?: string;
  readonly icon?: string;
  readonly tone?: PluginTone;
  readonly onClick?: (ctx: PluginUiContext) => void | Promise<void>;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render?: ComponentType<PluginComponentProps>;
}

export interface PluginThreadBadgeReg extends PluginRegistrationBase {
  readonly when?: (ctx: PluginThreadBadgeContext) => boolean;
  readonly badge?: (ctx: PluginThreadBadgeContext) => PluginBadgeDescriptor | null;
  readonly render?: ComponentType<PluginThreadBadgeProps>;
}

export interface PluginContextActionReg extends PluginRegistrationBase {
  readonly target: "global" | "project" | "thread" | "message";
  readonly label: string;
  readonly description?: string;
  readonly icon?: string;
  readonly destructive?: boolean;
  readonly when?: (ctx: PluginContextActionContext) => boolean;
  readonly onSelect: (ctx: PluginContextActionContext) => void | Promise<void>;
}

export interface PluginRightPanelSurfaceReg extends PluginRegistrationBase {
  readonly surfaceId: string;
  readonly title: string;
  readonly icon?: string;
  readonly description?: string;
  readonly showInTabMenu?: boolean;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginRightPanelSurfaceProps>;
}

export interface PluginThreadDetailsBlockReg extends PluginRegistrationBase {
  readonly title?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginThreadDetailsContext) => boolean;
  readonly render: ComponentType<PluginThreadDetailsProps>;
}

export interface PluginChatHeaderWidgetReg extends PluginRegistrationBase {
  readonly align?: "left" | "right";
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps>;
}

export interface PluginChatBannerReg extends PluginRegistrationBase {
  readonly placement: PluginChatBannerPlacement;
  readonly tone?: PluginTone;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps>;
}

export interface PluginComposerActionReg extends PluginRegistrationBase {
  readonly label: string;
  readonly tooltip?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly onClick?: (ctx: PluginUiContext) => void | Promise<void>;
  readonly render?: ComponentType<PluginComponentProps>;
}

export interface PluginSlashCommandReg extends PluginRegistrationBase {
  readonly name: string;
  readonly description?: string;
  readonly icon?: string;
  readonly argsHint?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly execute: (ctx: PluginSlashCommandContext) => void | string | Promise<void | string>;
}

export interface PluginMessageActionReg extends PluginRegistrationBase {
  readonly label: string;
  readonly icon?: string;
  readonly tooltip?: string;
  readonly roles?: ReadonlyArray<"user" | "assistant" | "system">;
  readonly when?: (ctx: PluginMessageActionContext) => boolean;
  readonly onClick: (ctx: PluginMessageActionContext) => void | Promise<void>;
}

export interface PluginToolRendererReg extends PluginRegistrationBase {
  readonly toolNames?: ReadonlyArray<string>;
  readonly itemTypes?: ReadonlyArray<string>;
  readonly match?: (
    toolName: string | null | undefined,
    itemType: string | null | undefined,
  ) => boolean;
  readonly priority?: number;
  readonly render: ComponentType<PluginToolRendererProps>;
}

export interface PluginSubagentDecoratorReg extends PluginRegistrationBase {
  readonly when?: (ctx: PluginSubagentContext) => boolean;
  readonly render: ComponentType<PluginSubagentDecoratorProps>;
}

export interface PluginViewReg extends PluginRegistrationBase {
  readonly path: string;
  readonly title: string;
  readonly icon?: string;
  readonly modal?: boolean;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginViewProps>;
}

export interface PluginGlobalHostReg extends PluginRegistrationBase {
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps>;
}

export type PluginBrowserDefaultsOverrideFn = (
  base: BrowserDefaults,
  ctx: PluginUiContext,
) => Partial<BrowserDefaults> | null | undefined;

export interface PluginBrowserDefaultsOverrideReg extends PluginRegistrationBase {
  readonly priority?: number;
  readonly override: Partial<BrowserDefaults> | PluginBrowserDefaultsOverrideFn;
}

export interface PluginBrowserSettingsSectionReg extends PluginRegistrationBase {
  readonly title?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginComponentProps>;
}

export interface PluginBrowserToolbarActionReg extends PluginRegistrationBase {
  readonly label: string;
  readonly tooltip?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginBrowserToolbarContext) => boolean;
  readonly onClick?: (ctx: PluginBrowserToolbarContext) => void | Promise<void>;
  readonly render?: ComponentType<PluginBrowserToolbarProps>;
}

export interface PluginLinkInterceptorReg extends PluginRegistrationBase {
  readonly priority?: number;
  readonly match: (url: string, ctx: PluginUiContext) => boolean;
  readonly handle: (url: string, ctx: PluginUiContext) => boolean | void | Promise<boolean | void>;
}

export interface PluginSettingsPageReg extends PluginRegistrationBase {
  readonly slug: string;
  readonly title: string;
  readonly description?: string;
  readonly icon?: string;
  readonly render: ComponentType<PluginSettingsPageProps>;
}

export interface PluginProjectSettingsSectionReg extends PluginRegistrationBase {
  readonly title?: string;
  readonly description?: string;
  readonly icon?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly render: ComponentType<PluginProjectSettingsProps>;
}

export interface PluginCommandReg extends PluginRegistrationBase {
  readonly title: string;
  readonly subtitle?: string;
  readonly category?: string;
  readonly keywords?: ReadonlyArray<string>;
  readonly icon?: string;
  readonly shortcut?: string;
  readonly when?: (ctx: PluginUiContext) => boolean;
  readonly run: (ctx: PluginUiContext) => void | Promise<void>;
}

export interface PluginKeybindingReg extends PluginRegistrationBase {
  readonly key: string;
  readonly when?: string | ((event: KeyboardEvent, ctx: PluginUiContext) => boolean);
  readonly capture?: boolean;
  readonly preventDefault?: boolean;
  readonly description?: string;
  readonly handler: (event: KeyboardEvent, ctx: PluginUiContext) => boolean | void | Promise<void>;
}

export interface PluginStylesheetReg extends PluginRegistrationBase {
  readonly css: string;
  readonly priority?: number;
  readonly media?: string;
}

export interface PluginHostContextSnapshot {
  readonly environmentId: EnvironmentId;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly threadId: ThreadId | null;
  readonly record: ScopedPluginRecord | null;
  readonly effectiveSettings: Readonly<Record<string, unknown>>;
}

export type PluginEventListener = (event: PluginEventMessage) => void;

export interface AmblyClientPluginHost {
  readonly version: 1;
  readonly environmentId: EnvironmentId;
  readonly pluginId: PluginId;
  readonly manifest: PluginManifest;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly jsxRuntime: typeof jsxRuntime;
  readonly h: typeof React.createElement;
  readonly Fragment: typeof React.Fragment;
  readonly ui: AmblyPluginUiKit;
  readonly icons: PluginIconLookup;
  readonly toast: PluginToastApi;
  readonly sidebar: {
    readonly registerSection: (
      spec: PluginRegistrationInput<PluginSidebarSectionReg>,
    ) => PluginDispose;
    readonly registerOverride: (
      spec: PluginRegistrationInput<PluginSidebarOverrideReg>,
    ) => PluginDispose;
    readonly registerNavItem: (
      spec: PluginRegistrationInput<PluginSidebarNavItemReg>,
    ) => PluginDispose;
    readonly registerFooterPill: (
      spec: PluginRegistrationInput<PluginSidebarFooterPillReg>,
    ) => PluginDispose;
    readonly registerThreadBadge: (
      spec: PluginRegistrationInput<PluginThreadBadgeReg>,
    ) => PluginDispose;
    readonly registerContextAction: (
      spec: PluginRegistrationInput<PluginContextActionReg>,
    ) => PluginDispose;
  };
  readonly rightPanel: {
    readonly registerSurface: (
      spec: PluginRegistrationInput<PluginRightPanelSurfaceReg>,
    ) => PluginDispose;
    readonly openSurface: (surfaceId: string, params?: Readonly<Record<string, unknown>>) => void;
    readonly closeSurface: (surfaceId: string) => void;
  };
  readonly threadDetails: {
    readonly registerBlock: (
      spec: PluginRegistrationInput<PluginThreadDetailsBlockReg>,
    ) => PluginDispose;
  };
  readonly chat: {
    readonly registerHeaderWidget: (
      spec: PluginRegistrationInput<PluginChatHeaderWidgetReg>,
    ) => PluginDispose;
    readonly registerBanner: (spec: PluginRegistrationInput<PluginChatBannerReg>) => PluginDispose;
    readonly registerComposerAction: (
      spec: PluginRegistrationInput<PluginComposerActionReg>,
    ) => PluginDispose;
    readonly registerSlashCommand: (
      spec: PluginRegistrationInput<PluginSlashCommandReg>,
    ) => PluginDispose;
    readonly registerMessageAction: (
      spec: PluginRegistrationInput<PluginMessageActionReg>,
    ) => PluginDispose;
    readonly registerToolRenderer: (
      spec: PluginRegistrationInput<PluginToolRendererReg>,
    ) => PluginDispose;
    readonly registerSubagentDecorator: (
      spec: PluginRegistrationInput<PluginSubagentDecoratorReg>,
    ) => PluginDispose;
  };
  readonly routes: {
    readonly registerView: (spec: PluginRegistrationInput<PluginViewReg>) => PluginDispose;
  };
  readonly overlays: {
    readonly registerGlobalHost: (
      spec: PluginRegistrationInput<PluginGlobalHostReg>,
    ) => PluginDispose;
  };
  readonly browser: {
    readonly registerDefaultsOverride: (
      spec: PluginRegistrationInput<PluginBrowserDefaultsOverrideReg>,
    ) => PluginDispose;
    readonly registerSettingsSection: (
      spec: PluginRegistrationInput<PluginBrowserSettingsSectionReg>,
    ) => PluginDispose;
    readonly registerToolbarAction: (
      spec: PluginRegistrationInput<PluginBrowserToolbarActionReg>,
    ) => PluginDispose;
    readonly registerLinkInterceptor: (
      spec: PluginRegistrationInput<PluginLinkInterceptorReg>,
    ) => PluginDispose;
  };
  readonly settings: {
    readonly registerPage: (spec: PluginRegistrationInput<PluginSettingsPageReg>) => PluginDispose;
    readonly registerProjectSection: (
      spec: PluginRegistrationInput<PluginProjectSettingsSectionReg>,
    ) => PluginDispose;
    readonly get: (projectId?: ProjectId | null) => Readonly<Record<string, unknown>>;
    readonly update: (
      settings: Record<string, unknown>,
      projectId?: ProjectId | null,
    ) => Promise<void>;
  };
  readonly commands: {
    readonly register: (spec: PluginRegistrationInput<PluginCommandReg>) => PluginDispose;
    readonly openPalette: (detail?: CommandPaletteOpenDetail) => void;
  };
  readonly keybindings: {
    readonly register: (spec: PluginRegistrationInput<PluginKeybindingReg>) => PluginDispose;
  };
  readonly styles: {
    readonly add: (
      css: string,
      options?: { readonly id?: string; readonly priority?: number; readonly media?: string },
    ) => PluginDispose;
  };
  readonly context: {
    readonly get: () => PluginHostContextSnapshot;
    readonly subscribe: (listener: (snapshot: PluginHostContextSnapshot) => void) => PluginDispose;
  };
  readonly navigation: {
    readonly openView: (viewPath: string, params?: Readonly<Record<string, string>>) => void;
    readonly openRoute: (to: string) => void;
    readonly openThread: (threadId: ThreadId, environmentId?: EnvironmentId) => void;
    readonly openExternal: (url: string) => Promise<void>;
  };
  readonly server: {
    readonly call: <T = unknown>(
      method: string,
      payload?: unknown,
      options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
    ) => Promise<T>;
    readonly runAction: <T = unknown>(
      actionId: string,
      payload?: unknown,
      options?: { readonly projectId?: ProjectId; readonly threadId?: ThreadId },
    ) => Promise<T>;
    readonly onEvent: (channel: string, listener: PluginEventListener) => PluginDispose;
    readonly fetchAssetText: (assetPath: string) => Promise<string>;
  };
  readonly app: {
    readonly getProjects: () => ReadonlyArray<EnvironmentProject>;
    readonly getActiveProject: () => EnvironmentProject | null;
    readonly getThreads: (projectId?: ProjectId | null) => ReadonlyArray<EnvironmentThreadShell>;
    readonly getActiveThread: () => EnvironmentThreadShell | null;
    readonly isActiveForProject: (projectId?: ProjectId | null) => boolean;
  };
}

export interface AmblyClientPluginModule {
  readonly activate?: (
    host: AmblyClientPluginHost,
  ) => void | PluginDispose | Promise<void | PluginDispose>;
  readonly deactivate?: () => void | Promise<void>;
  readonly default?: {
    readonly activate?: (
      host: AmblyClientPluginHost,
    ) => void | PluginDispose | Promise<void | PluginDispose>;
    readonly deactivate?: () => void | Promise<void>;
  };
}
