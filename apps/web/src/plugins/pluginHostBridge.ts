import * as React from "react";
import * as ReactDOM from "react-dom";
import * as jsxRuntime from "react/jsx-runtime";
import {
  Activity,
  Bot,
  Check,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  Code,
  Cpu,
  ExternalLink,
  Eye,
  FileCode,
  FileDiff,
  Filter,
  Folder,
  Gauge,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  Info,
  Layers,
  LayoutPanelLeft,
  ListChecks,
  Lock,
  PanelRight,
  Play,
  Plus,
  Puzzle,
  Radar,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldX,
  SlidersHorizontal,
  Terminal,
  Trash2,
  TriangleAlert,
  Unlock,
  Zap,
} from "lucide-react";

import { PullRequestGlyph } from "../components/pullRequest/pullRequestIcons";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Input } from "../components/ui/input";
import { ScrollArea } from "../components/ui/scroll-area";
import { Separator } from "../components/ui/separator";
import { Spinner } from "../components/ui/spinner";
import { Switch } from "../components/ui/switch";
import { Textarea } from "../components/ui/textarea";
import { toastManager } from "../components/ui/toast";
import { cn } from "../lib/utils";
import type {
  AmblyPluginUiKit,
  PluginIconComponent,
  PluginIconLookup,
  PluginToastApi,
  PluginToastOptions,
} from "./pluginTypes";

const PLUGIN_ICON_REGISTRY: Readonly<Record<string, PluginIconComponent>> = {
  shield: Shield,
  "shield-check": ShieldCheck,
  "shield-alert": ShieldAlert,
  "shield-x": ShieldX,
  "git-branch": GitBranch,
  "git-commit": GitCommitHorizontal,
  "git-pull-request": PullRequestGlyph.pullRequest,
  bot: Bot,
  cpu: Cpu,
  terminal: Terminal,
  check: Check,
  "check-circle": CircleCheck,
  "alert-triangle": TriangleAlert,
  "x-circle": CircleX,
  info: Info,
  play: Play,
  "refresh-cw": RefreshCw,
  settings: Settings,
  eye: Eye,
  layers: Layers,
  puzzle: Puzzle,
  folder: Folder,
  globe: Globe,
  lock: Lock,
  unlock: Unlock,
  activity: Activity,
  code: Code,
  "file-code": FileCode,
  "file-diff": FileDiff,
  "external-link": ExternalLink,
  "chevron-right": ChevronRight,
  clock: Clock,
  sliders: SlidersHorizontal,
  zap: Zap,
  radar: Radar,
  search: Search,
  trash: Trash2,
  plus: Plus,
  filter: Filter,
  "list-checks": ListChecks,
  gauge: Gauge,
  "layout-panel-left": LayoutPanelLeft,
  "panel-right": PanelRight,
};

const PLUGIN_ICON_NAMES: ReadonlyArray<string> = Object.freeze(Object.keys(PLUGIN_ICON_REGISTRY));

function normalizeIconName(name: string): string {
  return name
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[_\s]+/g, "-")
    .replace(/-icon$/, "");
}

export function getPluginIcon(name: string | null | undefined): PluginIconComponent {
  if (!name) return Puzzle;
  const normalized = normalizeIconName(name);
  if (Object.hasOwn(PLUGIN_ICON_REGISTRY, normalized)) {
    return PLUGIN_ICON_REGISTRY[normalized] ?? Puzzle;
  }
  return Puzzle;
}

const pluginIconLookup: PluginIconLookup = Object.assign((name: string) => getPluginIcon(name), {
  get: (name: string) => getPluginIcon(name),
  names: PLUGIN_ICON_NAMES,
});

const pluginUiKit: AmblyPluginUiKit = {
  Button,
  Badge,
  Input,
  Textarea,
  Switch,
  Spinner,
  Separator,
  ScrollArea,
  cn,
};

function addPluginToast(options: PluginToastOptions): string {
  return toastManager.add({
    ...(options.id !== undefined ? { id: options.id } : {}),
    type: options.type ?? "info",
    title: options.title,
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
  });
}

const pluginToastApi: PluginToastApi = {
  add: addPluginToast,
  info: (title, description) =>
    addPluginToast({
      type: "info",
      title,
      ...(description !== undefined ? { description } : {}),
    }),
  success: (title, description) =>
    addPluginToast({
      type: "success",
      title,
      ...(description !== undefined ? { description } : {}),
    }),
  warning: (title, description) =>
    addPluginToast({
      type: "warning",
      title,
      ...(description !== undefined ? { description } : {}),
    }),
  error: (title, description) =>
    addPluginToast({
      type: "error",
      title,
      ...(description !== undefined ? { description } : {}),
    }),
};

export interface AmblyPluginHostBridge {
  readonly version: 1;
  readonly React: typeof React;
  readonly ReactDOM: typeof ReactDOM;
  readonly jsxRuntime: typeof jsxRuntime;
  readonly h: typeof React.createElement;
  readonly Fragment: typeof React.Fragment;
  readonly ui: AmblyPluginUiKit;
  readonly icons: PluginIconLookup;
  readonly toast: PluginToastApi;
}

declare global {
  var __AMBLY_PLUGIN_HOST__: AmblyPluginHostBridge | undefined;
}

const HOST_BRIDGE: AmblyPluginHostBridge = Object.freeze({
  version: 1,
  React,
  ReactDOM,
  jsxRuntime,
  h: React.createElement,
  Fragment: React.Fragment,
  ui: pluginUiKit,
  icons: pluginIconLookup,
  toast: pluginToastApi,
});

export function installAmblyPluginHostBridge(): AmblyPluginHostBridge {
  if (globalThis.__AMBLY_PLUGIN_HOST__ !== HOST_BRIDGE) {
    globalThis.__AMBLY_PLUGIN_HOST__ = HOST_BRIDGE;
  }
  return HOST_BRIDGE;
}
