import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { BROWSER_EXTENSION_MCP_ROUTE } from "@t3tools/contracts/browserExtension";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings as ServerSettingsValue } from "@t3tools/contracts/settings";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as Types from "effect/Types";
import * as McpProtocol from "effect/ai/McpProtocol";
import * as McpSchema from "effect/ai/McpSchema";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- dedicated /mcp/helium-browser server with its own bearer + preview capability middleware.
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import packageJson from "../../package.json" with { type: "json" };
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import { advertisedJsonSchema } from "../mcp/advertisedJsonSchema.ts";
import { mayHoldQuotedKeys, unwrapQuotedArgumentKeys } from "../mcp/antigravityToolCall.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import { isLiveCallerShell } from "../mcp/threadAccess.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BrowserExtensionPairing } from "./BrowserExtensionPairing.ts";
import {
  HeliumBrowserEngine,
  HeliumBrowserError,
  HeliumSessionKey,
} from "./HeliumBrowserEngine.ts";

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
const NO_STORE_HEADERS = { "cache-control": "no-store" } as const;
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

const JsonObjectResult = Schema.Record(Schema.String, Schema.Unknown);

const SnapshotToolResult = Schema.Struct({
  tabId: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  isDiff: Schema.Boolean,
  tree: Schema.String,
  stats: Schema.Struct({
    totalNodes: Schema.Int,
    interactiveCount: Schema.Int,
    truncated: Schema.Boolean,
    elapsedMs: Schema.Finite,
  }),
  hasClosedShadowOrCrossOriginIframe: Schema.Boolean,
  note: Schema.String,
});

const ReadTextToolResult = Schema.Struct({
  tabId: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  text: Schema.String,
  truncated: Schema.Boolean,
  note: Schema.String,
});

const ScreenshotToolResult = Schema.Struct({
  tabId: Schema.Int,
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/webp"]),
  dataBase64: Schema.optional(Schema.String),
  width: Schema.Finite,
  height: Schema.Finite,
  cssWidth: Schema.optional(Schema.Finite),
  cssHeight: Schema.optional(Schema.Finite),
  scale: Schema.optional(Schema.Finite),
  filePath: Schema.optional(Schema.String),
  includeImage: Schema.Boolean,
});

const BatchStepSchema = Schema.Struct({
  action: Schema.Literals([
    "click",
    "fill",
    "press_key",
    "select_option",
    "hover",
    "scroll",
    "wait_for",
    "navigate",
  ]),
  tabId: Schema.optional(Schema.Int),
  ref: Schema.optional(Schema.String),
  selector: Schema.optional(Schema.String),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])),
  clickCount: Schema.optional(Schema.Int),
  modifiers: Schema.optional(Schema.Array(Schema.String)),
  force: Schema.optional(Schema.Boolean),
  value: Schema.optional(Schema.String),
  clear: Schema.optional(Schema.Boolean),
  submit: Schema.optional(Schema.Boolean),
  pressEnter: Schema.optional(Schema.Boolean),
  slowly: Schema.optional(Schema.Boolean),
  key: Schema.optional(Schema.String),
  label: Schema.optional(Schema.String),
  index: Schema.optional(Schema.Int),
  direction: Schema.optional(Schema.Literals(["up", "down", "left", "right", "top", "bottom"])),
  amount: Schema.optional(Schema.Finite),
  toRef: Schema.optional(Schema.String),
  useWheel: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String),
  textGone: Schema.optional(Schema.String),
  selectorGone: Schema.optional(Schema.String),
  urlIncludes: Schema.optional(Schema.String),
  loadState: Schema.optional(Schema.Literals(["load", "domcontentloaded", "networkidle"])),
  timeoutMs: Schema.optional(Schema.Int),
  navigateAction: Schema.optional(Schema.Literals(["goto", "back", "forward", "reload"])),
  url: Schema.optional(Schema.String),
  bypassCache: Schema.optional(Schema.Boolean),
  waitUntil: Schema.optional(Schema.Literals(["none", "domcontentloaded", "load"])),
});

const ListPagesTool = Tool.make("list_pages", {
  description:
    "List tabs currently shared in the Ambly tab group in Helium, plus connection and pause status. Call this first to discover tabIds.",
  parameters: Schema.Struct({
    includeMetadata: Schema.optional(
      Schema.Boolean.annotate({
        description: "Include extended tab metadata (windowId, index, pinned, audible, muted).",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "List Helium tabs")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const NewPageTool = Tool.make("new_page", {
  description:
    "Open one or more http(s) URLs in parallel inside the Ambly tab group in Helium and return their tabIds.",
  parameters: Schema.Struct({
    url: Schema.optional(Schema.String.annotate({ description: "Single URL to open." })),
    urls: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description: "Multiple URLs to open in parallel (up to 20).",
      }),
    ),
    active: Schema.optional(
      Schema.Boolean.annotate({
        description: "Whether to activate the newly opened tab (default false).",
      }),
    ),
    waitUntil: Schema.optional(
      Schema.Literals(["none", "domcontentloaded", "load"]).annotate({
        description: "Load state to wait for before returning.",
      }),
    ),
    timeoutMs: Schema.optional(
      Schema.Int.annotate({ description: "Timeout in milliseconds (default 15000)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Open Helium tab(s)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const ClosePagesTool = Tool.make("close_pages", {
  description: "Close one or more shared tabs in the Ambly tab group.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Single tabId to close." })),
    tabIds: Schema.optional(
      Schema.Array(Schema.Int).annotate({ description: "Multiple tabIds to close." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Close Helium tab(s)")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SelectPageTool = Tool.make("select_page", {
  description:
    "Activate a shared tab in Helium without stealing OS window focus unless focusWindow is true.",
  parameters: Schema.Struct({
    tabId: Schema.Int.annotate({ description: "Shared tabId to activate." }),
    focusWindow: Schema.optional(
      Schema.Boolean.annotate({ description: "Bring the Helium window to the foreground." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Select Helium tab")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const NavigateTool = Tool.make("navigate", {
  description: "Navigate a shared tab: goto a URL, go back, go forward, or reload.",
  parameters: Schema.Struct({
    tabId: Schema.optional(
      Schema.Int.annotate({ description: "Target tabId (defaults to last-used/active tab)." }),
    ),
    action: Schema.optional(
      Schema.Literals(["goto", "back", "forward", "reload"]).annotate({
        description: "Navigation action (default: goto).",
      }),
    ),
    url: Schema.optional(
      Schema.String.annotate({ description: "Destination URL when action is goto." }),
    ),
    bypassCache: Schema.optional(
      Schema.Boolean.annotate({ description: "Bypass cache when action is reload." }),
    ),
    waitUntil: Schema.optional(
      Schema.Literals(["none", "domcontentloaded", "load"]).annotate({
        description: "Load state to wait for (default: load).",
      }),
    ),
    timeoutMs: Schema.optional(
      Schema.Int.annotate({ description: "Timeout in milliseconds (default 15000)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Navigate Helium tab")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const DuplicatePageTool = Tool.make("duplicate_page", {
  description: "Duplicate a shared tab into the Ambly tab group.",
  parameters: Schema.Struct({
    tabId: Schema.optional(
      Schema.Int.annotate({ description: "Source tabId (defaults to last-used/active tab)." }),
    ),
    active: Schema.optional(
      Schema.Boolean.annotate({ description: "Activate the duplicated tab." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Duplicate Helium tab")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const SnapshotTool = Tool.make("snapshot", {
  description:
    "Capture a fast semantic accessibility tree of the page with stable [ref=eN] locators for click, fill, hover, drag, select_option, and scroll. Set diff=true after actions to see only added/removed lines. Prefer snapshot over screenshot for inspecting structure and forms.",
  parameters: Schema.Struct({
    tabId: Schema.optional(
      Schema.Int.annotate({ description: "Target tabId (defaults to last-used/active tab)." }),
    ),
    mode: Schema.optional(
      Schema.Literals(["interactive", "compact", "full"]).annotate({
        description:
          "interactive: controls only; compact (default): landmarks + controls + text; full: complete tree.",
      }),
    ),
    selector: Schema.optional(
      Schema.String.annotate({ description: "Scope snapshot to a CSS selector subtree." }),
    ),
    ref: Schema.optional(
      Schema.String.annotate({ description: "Scope snapshot to an existing element ref." }),
    ),
    diff: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Return compact +/- line diff against the previous snapshot of this tab and scope.",
      }),
    ),
    maxChars: Schema.optional(
      Schema.Int.annotate({ description: "Maximum characters in the tree (capped at 18000)." }),
    ),
    includeBounds: Schema.optional(
      Schema.Boolean.annotate({ description: "Include viewport @(x,y,w,h) bounds per node." }),
    ),
    includeCdpFallback: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Query CDP Accessibility tree when closed shadow DOM or cross-origin iframes are detected (default false).",
      }),
    ),
  }),
  success: SnapshotToolResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Snapshot page structure")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const FindTool = Tool.make("find", {
  description:
    "Search elements in a page by accessible name/text query, ARIA role, or CSS selector and return ranked matches with [ref=eN] handles.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    query: Schema.optional(
      Schema.String.annotate({
        description: "Text, label, placeholder, or accessible name to match.",
      }),
    ),
    role: Schema.optional(
      Schema.String.annotate({ description: "ARIA role filter (e.g. button, link, textbox)." }),
    ),
    selector: Schema.optional(Schema.String.annotate({ description: "CSS selector filter." })),
    limit: Schema.optional(
      Schema.Int.annotate({ description: "Maximum matches to return (default 20, max 100)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Find page elements")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const ReadTextTool = Tool.make("read_text", {
  description:
    "Extract clean readable markdown-like text from the main content or a CSS selector without noise, capped within 20 KB.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    selector: Schema.optional(
      Schema.String.annotate({ description: "Optional root CSS selector." }),
    ),
    includeLinks: Schema.optional(
      Schema.Boolean.annotate({ description: "Format links as [text](href)." }),
    ),
    maxChars: Schema.optional(
      Schema.Int.annotate({ description: "Maximum characters to return (default 18000)." }),
    ),
  }),
  success: ReadTextToolResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Read page text")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const ClickTool = Tool.make("click", {
  description:
    "Click an element by ref, CSS selector, or (x, y) coordinates using native trusted input events. Detects occlusion by modals/overlays and reports the blocking element unless force=true.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    ref: Schema.optional(
      Schema.String.annotate({ description: "Element ref from snapshot/find." }),
    ),
    selector: Schema.optional(Schema.String.annotate({ description: "CSS selector." })),
    x: Schema.optional(Schema.Finite.annotate({ description: "Viewport X coordinate." })),
    y: Schema.optional(Schema.Finite.annotate({ description: "Viewport Y coordinate." })),
    button: Schema.optional(
      Schema.Literals(["left", "right", "middle"]).annotate({
        description: "Mouse button (default left).",
      }),
    ),
    clickCount: Schema.optional(
      Schema.Int.annotate({
        description: "1 for single click, 2 for double click, 3 for triple click.",
      }),
    ),
    modifiers: Schema.optional(
      Schema.Array(Schema.String).annotate({
        description: "Modifier keys held during click (Alt, Control, Meta, Shift).",
      }),
    ),
    force: Schema.optional(
      Schema.Boolean.annotate({
        description: "Bypass occlusion detection and click anyway (default false).",
      }),
    ),
    snapshotAfter: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return a compact diff snapshot immediately after clicking.",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Click page element")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const FillTool = Tool.make("fill", {
  description:
    "Fill an input, textarea, select, checkbox, or rich contentEditable editor (Lexical/ProseMirror/Monaco/CodeMirror) by ref or selector, or omit both to type into the currently focused element.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    ref: Schema.optional(
      Schema.String.annotate({ description: "Element ref from snapshot/find." }),
    ),
    selector: Schema.optional(Schema.String.annotate({ description: "CSS selector." })),
    value: Schema.String.annotate({ description: "Text value to enter." }),
    clear: Schema.optional(
      Schema.Boolean.annotate({
        description: "Replace existing content before typing (default true).",
      }),
    ),
    submit: Schema.optional(
      Schema.Boolean.annotate({ description: "Submit the enclosing form after filling." }),
    ),
    pressEnter: Schema.optional(
      Schema.Boolean.annotate({ description: "Press Enter after filling." }),
    ),
    slowly: Schema.optional(
      Schema.Boolean.annotate({
        description: "Type character-by-character with trusted key events (max 2000 chars).",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Fill form field")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const HoverTool = Tool.make("hover", {
  description:
    "Move the pointer over an element (ref, selector, or x/y) to reveal menus or tooltips.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    ref: Schema.optional(Schema.String.annotate({ description: "Element ref." })),
    selector: Schema.optional(Schema.String.annotate({ description: "CSS selector." })),
    x: Schema.optional(Schema.Finite.annotate({ description: "Viewport X coordinate." })),
    y: Schema.optional(Schema.Finite.annotate({ description: "Viewport Y coordinate." })),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Hover page element")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const DragTool = Tool.make("drag", {
  description:
    "Drag smoothly from a source element/coordinate to a target element/coordinate using trusted pointer events.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    sourceRef: Schema.optional(Schema.String.annotate({ description: "Source element ref." })),
    sourceSelector: Schema.optional(
      Schema.String.annotate({ description: "Source CSS selector." }),
    ),
    startX: Schema.optional(Schema.Finite.annotate({ description: "Start viewport X." })),
    startY: Schema.optional(Schema.Finite.annotate({ description: "Start viewport Y." })),
    targetRef: Schema.optional(Schema.String.annotate({ description: "Target element ref." })),
    targetSelector: Schema.optional(
      Schema.String.annotate({ description: "Target CSS selector." }),
    ),
    endX: Schema.optional(Schema.Finite.annotate({ description: "End viewport X." })),
    endY: Schema.optional(Schema.Finite.annotate({ description: "End viewport Y." })),
    steps: Schema.optional(
      Schema.Int.annotate({ description: "Intermediate pointer steps (2-30, default 10)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Drag and drop")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const PressKeyTool = Tool.make("press_key", {
  description:
    "Press a key or shortcut combo (e.g. Enter, Escape, Tab, ArrowDown, Meta+k, Control+a, Shift+Tab) using trusted keyboard events.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    key: Schema.String.annotate({
      description: "Key or chord like Enter, Escape, Backspace, Meta+k, Control+Shift+r.",
    }),
    ref: Schema.optional(
      Schema.String.annotate({ description: "Optional element ref to focus before pressing." }),
    ),
    selector: Schema.optional(
      Schema.String.annotate({ description: "Optional CSS selector to focus before pressing." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Press keyboard key")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const SelectOptionTool = Tool.make("select_option", {
  description:
    "Select an option in a native <select> or ARIA combobox/listbox by value, label, or index.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    ref: Schema.optional(Schema.String.annotate({ description: "Element ref." })),
    selector: Schema.optional(Schema.String.annotate({ description: "CSS selector." })),
    value: Schema.optional(Schema.String.annotate({ description: "Option value attribute." })),
    label: Schema.optional(Schema.String.annotate({ description: "Visible option label." })),
    index: Schema.optional(Schema.Int.annotate({ description: "Zero-based option index." })),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Select dropdown option")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ScrollTool = Tool.make("scroll", {
  description: "Scroll the page or a scrollable container, or scroll an element ref into view.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    ref: Schema.optional(Schema.String.annotate({ description: "Scrollable container ref." })),
    selector: Schema.optional(
      Schema.String.annotate({ description: "Scrollable container CSS selector." }),
    ),
    direction: Schema.optional(
      Schema.Literals(["up", "down", "left", "right", "top", "bottom"]).annotate({
        description: "Scroll direction (default down).",
      }),
    ),
    amount: Schema.optional(Schema.Finite.annotate({ description: "Scroll delta in pixels." })),
    toRef: Schema.optional(
      Schema.String.annotate({ description: "Scroll this element ref into view." }),
    ),
    useWheel: Schema.optional(
      Schema.Boolean.annotate({
        description:
          "Dispatch a native mouse wheel event instead of programmatic scrollTo (for canvas, maps, or virtualized lists).",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Scroll page")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const BatchTool = Tool.make("batch", {
  description:
    "Execute up to 20 sequential browser steps (click, fill, press_key, select_option, hover, scroll, wait_for, navigate) in one tool call, optionally returning a compact diff snapshot at the end.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Default tabId for all steps." })),
    steps: Schema.Array(BatchStepSchema).annotate({
      description: "Ordered list of 1 to 20 browser actions.",
    }),
    stopOnError: Schema.optional(
      Schema.Boolean.annotate({
        description: "Stop remaining steps on first failure (default true).",
      }),
    ),
    snapshotAfter: Schema.optional(
      Schema.Boolean.annotate({
        description: "Return a compact diff snapshot after the batch completes.",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Run batch browser steps")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ScreenshotTool = Tool.make("screenshot", {
  description:
    "Capture a visual screenshot of the tab, full page, an element (ref/selector), or a cropped region (clip). Set annotate=true to overlay Set-of-Mark [eN] labels. Set save=true to write to disk and return filePath.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    format: Schema.optional(
      Schema.Literals(["png", "jpeg", "webp"]).annotate({
        description: "Image format (default jpeg).",
      }),
    ),
    quality: Schema.optional(
      Schema.Int.annotate({ description: "Compression quality 0-100 for jpeg/webp (default 80)." }),
    ),
    fullPage: Schema.optional(
      Schema.Boolean.annotate({ description: "Capture beyond the viewport." }),
    ),
    ref: Schema.optional(
      Schema.String.annotate({ description: "Clip screenshot to this element ref." }),
    ),
    selector: Schema.optional(
      Schema.String.annotate({ description: "Clip screenshot to this CSS selector." }),
    ),
    clip: Schema.optional(
      Schema.Struct({
        x: Schema.Finite.annotate({ description: "Clip region X coordinate in CSS pixels." }),
        y: Schema.Finite.annotate({ description: "Clip region Y coordinate in CSS pixels." }),
        width: Schema.Finite.annotate({ description: "Clip region width in CSS pixels (> 0)." }),
        height: Schema.Finite.annotate({ description: "Clip region height in CSS pixels (> 0)." }),
      }).annotate({
        description:
          "Clip screenshot to an explicit rectangular region (x, y, width, height in CSS pixels) to zoom in on a detail.",
      }),
    ),
    annotate: Schema.optional(
      Schema.Boolean.annotate({
        description: "Overlay Set-of-Mark [eN] ref badges during capture.",
      }),
    ),
    save: Schema.optional(
      Schema.Boolean.annotate({ description: "Save image file to disk and return filePath." }),
    ),
    includeImage: Schema.optional(
      Schema.Boolean.annotate({
        description: "Include inline image block in the MCP response (default true).",
      }),
    ),
  }),
  success: ScreenshotToolResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Capture page screenshot")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const WaitForTool = Tool.make("wait_for", {
  description:
    "Wait until text appears/disappears, a selector appears/disappears, the URL contains a substring, or the page finishes loading.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    text: Schema.optional(Schema.String.annotate({ description: "Visible text to wait for." })),
    textGone: Schema.optional(
      Schema.String.annotate({ description: "Visible text to wait to disappear." }),
    ),
    selector: Schema.optional(
      Schema.String.annotate({ description: "CSS selector to wait to become visible." }),
    ),
    selectorGone: Schema.optional(
      Schema.String.annotate({ description: "CSS selector to wait to disappear." }),
    ),
    urlIncludes: Schema.optional(
      Schema.String.annotate({ description: "Substring to wait for in location.href." }),
    ),
    loadState: Schema.optional(
      Schema.Literals(["load", "domcontentloaded", "networkidle"]).annotate({
        description: "Wait for tab navigation load state (load, domcontentloaded, or networkidle).",
      }),
    ),
    timeoutMs: Schema.optional(
      Schema.Int.annotate({
        description: "Timeout in milliseconds (default 10000, max 60000).",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Wait for page condition")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const HandleDialogTool = Tool.make("handle_dialog", {
  description:
    "Accept, dismiss, or check the status of an open alert/confirm/prompt JavaScript dialog.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    action: Schema.Literals(["accept", "dismiss", "status"]).annotate({
      description: "accept or dismiss an open dialog, or status to check if one is open.",
    }),
    promptText: Schema.optional(
      Schema.String.annotate({ description: "Text to enter when accepting a prompt() dialog." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Handle browser dialog")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ConsoleMessagesTool = Tool.make("console_messages", {
  description: "Read buffered console logs and uncaught exceptions for a shared tab.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    onlyErrors: Schema.optional(
      Schema.Boolean.annotate({ description: "Return only error/exception entries." }),
    ),
    pattern: Schema.optional(
      Schema.String.annotate({
        description: "Case-insensitive substring or /regex/ filter on message text or URL.",
      }),
    ),
    clear: Schema.optional(
      Schema.Boolean.annotate({ description: "Clear the console buffer after reading." }),
    ),
    limit: Schema.optional(
      Schema.Int.annotate({ description: "Maximum entries to return (default 50, max 200)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Read console messages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const NetworkRequestsTool = Tool.make("network_requests", {
  description:
    "Read buffered network requests and responses (with sensitive auth/cookie headers redacted) for a shared tab.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    urlPattern: Schema.optional(
      Schema.String.annotate({
        description: "Case-insensitive substring or /regex/ filter on request URL.",
      }),
    ),
    statusMin: Schema.optional(
      Schema.Int.annotate({ description: "Filter responses with HTTP status >= statusMin." }),
    ),
    failedOnly: Schema.optional(
      Schema.Boolean.annotate({ description: "Return only failed or 4xx/5xx requests." }),
    ),
    includeHeaders: Schema.optional(
      Schema.Boolean.annotate({
        description: "Include redacted request/response headers (default false).",
      }),
    ),
    clear: Schema.optional(
      Schema.Boolean.annotate({ description: "Clear the network buffer after reading." }),
    ),
    limit: Schema.optional(
      Schema.Int.annotate({ description: "Maximum entries to return (default 50, max 200)." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Read network requests")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.OpenWorld, true);

const EvaluateTool = Tool.make("evaluate", {
  description:
    "Evaluate a JavaScript expression in the page context and return its JSON-serializable result (capped at 20 KB).",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    expression: Schema.String.annotate({ description: "JavaScript expression to evaluate." }),
    awaitPromise: Schema.optional(
      Schema.Boolean.annotate({ description: "Await Promise results (default true)." }),
    ),
    timeoutMs: Schema.optional(
      Schema.Int.annotate({
        description: "Timeout in milliseconds (default 10000, max 30000).",
      }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Evaluate JavaScript")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.OpenWorld, true);

const ResizeViewportTool = Tool.make("resize_viewport", {
  description:
    "Override the tab viewport dimensions, device scale factor, mobile emulation, or prefers-color-scheme, or reset overrides.",
  parameters: Schema.Struct({
    tabId: Schema.optional(Schema.Int.annotate({ description: "Target tabId." })),
    width: Schema.optional(Schema.Int.annotate({ description: "Viewport width in CSS pixels." })),
    height: Schema.optional(Schema.Int.annotate({ description: "Viewport height in CSS pixels." })),
    deviceScaleFactor: Schema.optional(
      Schema.Finite.annotate({ description: "Device pixel ratio (default 1)." }),
    ),
    mobile: Schema.optional(Schema.Boolean.annotate({ description: "Emulate mobile viewport." })),
    colorScheme: Schema.optional(
      Schema.Literals(["dark", "light", "system"]).annotate({
        description: "Emulate prefers-color-scheme.",
      }),
    ),
    reset: Schema.optional(
      Schema.Boolean.annotate({ description: "Clear all viewport and color-scheme overrides." }),
    ),
  }),
  success: JsonObjectResult,
  failure: HeliumBrowserError,
})
  .annotate(Tool.Title, "Resize viewport")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, true);

const HeliumBrowserToolkit = Toolkit.make(
  ListPagesTool,
  NewPageTool,
  ClosePagesTool,
  SelectPageTool,
  NavigateTool,
  DuplicatePageTool,
  SnapshotTool,
  FindTool,
  ReadTextTool,
  ClickTool,
  FillTool,
  HoverTool,
  DragTool,
  PressKeyTool,
  SelectOptionTool,
  ScrollTool,
  BatchTool,
  ScreenshotTool,
  WaitForTool,
  HandleDialogTool,
  ConsoleMessagesTool,
  NetworkRequestsTool,
  EvaluateTool,
  ResizeViewportTool,
);

const heliumHandlersLayer = HeliumBrowserToolkit.toLayer(
  Effect.gen(function* () {
    const engine = yield* HeliumBrowserEngine;
    return {
      list_pages: (input) => engine.listPages(input).pipe(Effect.map((res) => ({ ...res }))),
      new_page: (input) => engine.newPage(input),
      close_pages: (input) => engine.closePages(input),
      select_page: (input) => engine.selectPage(input),
      navigate: (input) => engine.navigate(input),
      duplicate_page: (input) => engine.duplicatePage(input),
      snapshot: (input) => engine.snapshot(input),
      find: (input) => engine.find(input),
      read_text: (input) => engine.readText(input),
      click: (input) => engine.click(input),
      fill: (input) => engine.fill(input),
      hover: (input) => engine.hover(input),
      drag: (input) => engine.drag(input),
      press_key: (input) => engine.pressKey(input),
      select_option: (input) => engine.selectOption(input),
      scroll: (input) => engine.scroll(input),
      batch: (input) => engine.batch(input),
      screenshot: (input) => engine.screenshot(input),
      wait_for: (input) => engine.waitFor(input),
      handle_dialog: (input) => engine.handleDialog(input),
      console_messages: (input) => engine.consoleMessages(input),
      network_requests: (input) => engine.networkRequests(input),
      evaluate: (input) => engine.evaluate(input),
      resize_viewport: (input) => engine.resizeViewport(input),
    };
  }),
);

const isLoopbackAddress = (address: string | undefined): boolean =>
  address === "::1" || (address !== undefined && /^(::ffff:)?127\./.test(address));

const PROXY_HEADERS = [
  "forwarded",
  "x-real-ip",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "cf-ray",
  "cf-connecting-ip",
  "cdn-loop",
  "true-client-ip",
  "via",
] as const;

const isLoopbackHostHeader = (host: string | undefined): boolean => {
  if (host === undefined) return false;
  const trimmed = host.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close === -1) return false;
    const addr = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest.length > 0 && !/^:\d+$/.test(rest)) return false;
    return addr === "::1";
  }
  const colon = trimmed.indexOf(":");
  const hostname = colon === -1 ? trimmed : trimmed.slice(0, colon);
  if (colon !== -1 && !/^\d+$/.test(trimmed.slice(colon + 1))) return false;
  return hostname === "127.0.0.1" || hostname === "localhost";
};

// Reject browser Origins, non-loopback Hosts, reverse-proxy/tunnel headers, and non-loopback peers.
const isLocalMcpRequest = (request: HttpServerRequest.HttpServerRequest): boolean => {
  if (request.headers.origin !== undefined || !isLoopbackHostHeader(request.headers.host)) {
    return false;
  }
  if (PROXY_HEADERS.some((header) => request.headers[header] !== undefined)) {
    return false;
  }
  const incoming = NodeHttpServerRequest.toIncomingMessage(request) as
    | { readonly socket?: { readonly remoteAddress?: string | undefined } | undefined }
    | undefined;
  const socket = incoming?.socket;
  if (socket !== undefined && !isLoopbackAddress(socket.remoteAddress)) {
    return false;
  }
  return true;
};

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

const rebuildPostRequestWithBody = (
  request: HttpServerRequest.HttpServerRequest,
  body: Uint8Array,
): HttpServerRequest.HttpServerRequest => {
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value !== undefined && key.toLowerCase() !== "content-length") {
      headers.set(key, value);
    }
  }
  const href = Option.match(requestUrl(request), {
    onNone: () => `http://127.0.0.1${request.url}`,
    onSome: (url) => url.href,
  });
  return HttpServerRequest.fromWeb(
    new Request(href, {
      method: request.method,
      headers,
      body: body as Uint8Array<ArrayBuffer>,
    }),
  );
};

const forbiddenJson = (error: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ error, message }, { status: 403, headers: NO_STORE_HEADERS });

type HeliumMcpAuthMiddleware = (
  httpEffect: Effect.Effect<HttpServerResponse.HttpServerResponse, Types.unhandled>,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const makeHeliumMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const pairing = yield* Effect.serviceOption(BrowserExtensionPairing);
  const threadManagement = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const wakes = yield* ProviderContinuationRequests.ProviderContinuationRequests;

  let cachedSettingsRef: ServerSettingsValue | undefined;
  let cachedProviderDrivers: ReadonlyMap<string, string | undefined> = new Map();

  const isAntigravityInstance = (
    settings: ServerSettingsValue | undefined,
    providerInstanceId: string | undefined,
  ): boolean => {
    if (settings === undefined || providerInstanceId === undefined) return false;
    if (settings !== cachedSettingsRef) {
      const configMap = deriveProviderInstanceConfigMap(settings);
      const next = new Map<string, string | undefined>();
      for (const [id, entry] of Object.entries(configMap)) {
        next.set(id, entry?.driver);
      }
      cachedSettingsRef = settings;
      cachedProviderDrivers = next;
    }
    return cachedProviderDrivers.get(providerInstanceId) === "antigravity";
  };

  const hasThreadLookup = Option.isSome(threadManagement) || Option.isSome(projections);

  const loadThreadShell = (threadId: ThreadId): Effect.Effect<OrchestrationV2ThreadShell | null> =>
    Option.isSome(threadManagement)
      ? threadManagement.value.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))
      : Option.isSome(projections)
        ? projections.value.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null))
        : Effect.succeed(null);

  const loadLiveThreadShell = Effect.fnUntraced(function* (threadId: ThreadId) {
    const loadActive = Effect.gen(function* () {
      while (true) {
        const nextRun = wakes.settled?.(threadId);
        const current = yield* loadThreadShell(threadId);
        if (nextRun === undefined || current?.activeRunId !== null) return current;
        yield* nextRun;
      }
    });
    return yield* loadActive.pipe(
      Effect.timeoutOption("10 seconds"),
      Effect.flatMap(
        Option.match({ onNone: () => loadThreadShell(threadId), onSome: Effect.succeed }),
      ),
    );
  });

  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!isLocalMcpRequest(request)) {
      return HttpServerResponse.empty({ status: 403, headers: NO_STORE_HEADERS });
    }

    const declaredLength = Number(request.headers["content-length"] ?? "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_REQUEST_BYTES) {
      return HttpServerResponse.empty({ status: 413, headers: NO_STORE_HEADERS });
    }

    const bearer = parseBearerToken(request) ?? "";
    const scope = yield* registry.resolve(bearer);
    if (scope === undefined) {
      return HttpServerResponse.jsonUnsafe(
        {
          error: "invalid_mcp_credential",
          message: "A valid T3 Code MCP credential is required.",
        },
        {
          status: 401,
          headers: {
            ...NO_STORE_HEADERS,
            "www-authenticate": 'Bearer error="invalid_token"',
          },
        },
      );
    }

    if (!scope.capabilities.has("preview")) {
      return forbiddenJson(
        "browser_access_disabled",
        "Browser automation is disabled for this thread or project.",
      );
    }

    if (Option.isSome(pairing)) {
      const paired = yield* pairing.value.isPaired.pipe(Effect.orElseSucceed(() => false));
      if (!paired) {
        return forbiddenJson(
          "browser_extension_unpaired",
          "Helium browser extension is not paired.",
        );
      }
    }

    let callerShell: OrchestrationV2ThreadShell | null | undefined;
    if (hasThreadLookup) {
      callerShell = yield* loadLiveThreadShell(scope.thread.threadId);
      if (callerShell === null || callerShell.deletedAt !== null) {
        return forbiddenJson("thread_not_found", "The calling thread was not found.");
      }
      if (callerShell.archivedAt !== null) {
        return forbiddenJson("thread_archived", "The calling thread is archived.");
      }
      if (callerShell.linkOrigin !== undefined) {
        return forbiddenJson(
          "linked_caller_denied",
          "Linked-environment threads cannot access the local Helium browser.",
        );
      }
      if (!isLiveCallerShell(callerShell, scope.thread.providerInstanceId)) {
        return forbiddenJson(
          "parent_not_active",
          "The calling provider no longer owns an active thread run.",
        );
      }
    }

    let settings: ServerSettingsValue | undefined;
    if (Option.isSome(serverSettings)) {
      settings = yield* serverSettings.value.getSettings.pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (settings === undefined) {
        return forbiddenJson(
          "browser_access_disabled",
          "Could not verify browser automation settings.",
        );
      }
      const effective = resolveProjectSettings(settings, callerShell?.projectId ?? null).settings;
      if (!effective.enableAgentBrowserAccess) {
        return forbiddenJson(
          "browser_access_disabled",
          "Browser automation is disabled for this thread or project.",
        );
      }
    }

    return yield* Effect.gen(function* () {
      let effectiveRequest = request;
      if (
        request.method === "POST" &&
        isAntigravityInstance(settings, scope.thread.providerInstanceId)
      ) {
        const read = yield* request.arrayBuffer.pipe(
          Effect.asSome,
          Effect.catchTags({ HttpServerError: () => Effect.succeedNone }),
        );
        if (Option.isNone(read)) {
          return HttpServerResponse.empty({ status: 413, headers: NO_STORE_HEADERS });
        }
        const bytes = new Uint8Array(read.value);
        if (mayHoldQuotedKeys(bytes)) {
          const rewritten = unwrapQuotedArgumentKeys(bytes);
          if (rewritten !== bytes) {
            effectiveRequest = rebuildPostRequestWithBody(request, rewritten);
          }
        }
      }

      if (yield* isUndefinedNotification(effectiveRequest)) {
        return HttpServerResponse.empty({ status: 202, headers: NO_STORE_HEADERS });
      }

      const run =
        effectiveRequest === request
          ? httpEffect
          : Effect.provideService(
              httpEffect,
              HttpServerRequest.HttpServerRequest,
              effectiveRequest,
            );

      return yield* run.pipe(
        Effect.provideService(HeliumSessionKey, scope.thread.threadId),
        Effect.map(normalizeMcpHttpResponse),
      );
    }).pipe(
      Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_REQUEST_BYTES)),
    );
  }) satisfies HeliumMcpAuthMiddleware;
});

const layerHeliumMcpAuthMiddleware = HttpRouter.middleware(makeHeliumMcpAuthMiddleware).layer;

const withAdvertisedSchemas = Effect.fn("HeliumMcpHttp.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool")(function (options) {
      const tool = tools[options.tool.name];
      // oxlint-disable-next-line t3code/no-raw-mcp-registration -- dedicated /mcp/helium-browser server isolated from /mcp via Layer.fresh.
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

const heliumRegistrations = Layer.effectDiscard(
  withAdvertisedSchemas(
    HeliumBrowserToolkit,
    // oxlint-disable-next-line t3code/no-raw-mcp-registration -- dedicated /mcp/helium-browser server isolated from /mcp via Layer.fresh.
    McpServer.registerToolkit(HeliumBrowserToolkit, {
      content: {
        snapshot: (result) => {
          const flags = [
            result.isDiff ? "diff" : "full",
            `${result.stats.totalNodes} nodes`,
            `${result.stats.interactiveCount} interactive`,
            `${result.stats.elapsedMs}ms`,
            ...(result.stats.truncated ? ["truncated"] : []),
            ...(result.hasClosedShadowOrCrossOriginIframe
              ? ["closed-shadow-or-oopif (pass includeCdpFallback=true to inspect)"]
              : []),
          ].join(", ");
          const header = [
            `tabId: ${result.tabId} | ${result.title || "(untitled)"}`,
            `url: ${result.url}`,
            `stats: ${flags}`,
            result.note,
          ].join("\n");
          return [{ type: "text" as const, text: `${header}\n\n${result.tree}` }];
        },
        read_text: (result) => {
          const header = [
            `tabId: ${result.tabId} | ${result.title || "(untitled)"}${result.truncated ? " [truncated]" : ""}`,
            `url: ${result.url}`,
            result.note,
          ].join("\n");
          return [{ type: "text" as const, text: `${header}\n\n${result.text}` }];
        },
        screenshot: (result) => {
          const metadata = {
            tabId: result.tabId,
            mimeType: result.mimeType,
            width: result.width,
            height: result.height,
            ...(result.cssWidth === undefined ? {} : { cssWidth: result.cssWidth }),
            ...(result.cssHeight === undefined ? {} : { cssHeight: result.cssHeight }),
            ...(result.scale === undefined ? {} : { scale: result.scale }),
            ...(result.filePath === undefined ? {} : { filePath: result.filePath }),
          };
          return [
            { type: "text" as const, text: JSON.stringify(metadata) },
            ...(result.includeImage && result.dataBase64 !== undefined
              ? [
                  {
                    type: "image" as const,
                    data: Buffer.from(result.dataBase64, "base64"),
                    mimeType: result.mimeType,
                  },
                ]
              : []),
          ];
        },
      },
    }),
  ),
).pipe(Layer.provide(heliumHandlersLayer));

// Layer.fresh gives /mcp/helium-browser its own McpServer registry so tools never mix with /mcp.
const heliumMcpServerLayer = Layer.fresh(
  McpServer.layerHttp({
    name: "helium-browser",
    version: packageJson.version,
    path: BROWSER_EXTENSION_MCP_ROUTE,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    instructions:
      "Fast local Helium browser automation for tabs inside the user's Ambly tab group. Start with list_pages or new_page, use snapshot (and snapshot diff=true) to inspect structure and get [ref=eN] locators, use batch for multi-step flows, and screenshot only when visual inspection is needed.",
    registrations: heliumRegistrations,
  }).pipe(Layer.provide(layerHeliumMcpAuthMiddleware)),
);

export const routeLayer = Layer.effectDiscard(Effect.void).pipe(
  Layer.provide(heliumMcpServerLayer),
);
