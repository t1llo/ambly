import type { AgentFeedbackMode } from "@t3tools/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import type { PluginInstructionEntry } from "@t3tools/provider-core/server/ProviderAdapter";
import {
  buildRuntimeInstructions,
  formatPluginInstructionsSection,
} from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  t3CodeOrchestrationSections,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;
// Keep each plugin chunk strictly under 3,800 UTF-8 bytes to leave headroom below Codex's cap.
const CODEX_PLUGIN_INSTRUCTION_MAX_BYTES = 3_799;
const PLUGIN_INSTRUCTIONS_CLOSE_TAG_PATTERN = /<\/plugin_instructions>/gi;
const textEncoder = new TextEncoder();

const utf8ByteLength = (value: string): number => textEncoder.encode(value).length;

function takeUtf8PrefixOffset(text: string, maxBytes: number): number {
  let bytes = 0;
  let offset = 0;
  for (const char of text) {
    const charBytes = utf8ByteLength(char);
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    offset += char.length;
  }
  if (offset === 0 && text.length > 0) {
    const first = text.codePointAt(0);
    return first !== undefined && first > 0xffff ? 2 : 1;
  }
  return offset;
}

function splitOversizedPluginEntry(entry: PluginInstructionEntry, maxBytes: number): Array<string> {
  const probe = formatPluginInstructionsSection([{ ...entry, text: "x" }]);
  if (probe === null) return [];
  const wrapperBytes = utf8ByteLength(probe) - 1;
  const bodyBudget = Math.max(16, maxBytes - wrapperBytes);
  // Pre-escape closing tags before measuring so formatPluginInstructionsSection cannot grow bytes.
  let remaining = entry.text
    .trim()
    .replaceAll(PLUGIN_INSTRUCTIONS_CLOSE_TAG_PATTERN, "‹/plugin_instructions›");
  const pieces: Array<string> = [];
  while (remaining.length > 0) {
    const hardLimit = takeUtf8PrefixOffset(remaining, bodyBudget);
    if (hardLimit >= remaining.length) {
      pieces.push(remaining);
      break;
    }
    const window = remaining.slice(0, hardLimit);
    const paragraphBreak = window.lastIndexOf("\n\n");
    const lineBreak = paragraphBreak > 0 ? -1 : window.lastIndexOf("\n");
    const spaceBreak =
      paragraphBreak > 0 || lineBreak > 0
        ? -1
        : Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t"));
    const splitAt =
      paragraphBreak > 0
        ? paragraphBreak
        : lineBreak > 0
          ? lineBreak
          : spaceBreak > 0
            ? spaceBreak
            : hardLimit;
    const candidate = remaining.slice(0, splitAt).trimEnd();
    if (candidate.length > 0) {
      pieces.push(candidate);
      remaining = remaining.slice(splitAt).trimStart();
    } else {
      pieces.push(remaining.slice(0, hardLimit));
      remaining = remaining.slice(hardLimit).trimStart();
    }
  }
  return pieces;
}

function chunkPluginInstructionsForCodex(
  entries: ReadonlyArray<PluginInstructionEntry> | undefined,
): ReadonlyArray<string> {
  if (entries === undefined || entries.length === 0) return [];
  const whole = formatPluginInstructionsSection(entries);
  if (whole === null) return [];
  if (utf8ByteLength(whole) <= CODEX_PLUGIN_INSTRUCTION_MAX_BYTES) {
    return [whole];
  }

  const chunks: Array<string> = [];
  let currentBatch: Array<PluginInstructionEntry> = [];

  const flushBatch = () => {
    if (currentBatch.length === 0) return;
    const formatted = formatPluginInstructionsSection(currentBatch);
    if (formatted !== null) chunks.push(formatted);
    currentBatch = [];
  };

  for (const entry of entries) {
    const single = formatPluginInstructionsSection([entry]);
    if (single === null) continue;

    if (utf8ByteLength(single) <= CODEX_PLUGIN_INSTRUCTION_MAX_BYTES) {
      if (currentBatch.length > 0) {
        const combined = formatPluginInstructionsSection([...currentBatch, entry]);
        if (combined !== null && utf8ByteLength(combined) <= CODEX_PLUGIN_INSTRUCTION_MAX_BYTES) {
          currentBatch.push(entry);
          continue;
        }
        flushBatch();
      }
      currentBatch.push(entry);
      continue;
    }

    flushBatch();
    for (const piece of splitOversizedPluginEntry(entry, CODEX_PLUGIN_INSTRUCTION_MAX_BYTES)) {
      const formatted = formatPluginInstructionsSection([{ ...entry, text: piece }]);
      if (formatted !== null) chunks.push(formatted);
    }
  }
  flushBatch();
  return chunks;
}

export function buildCodexPluginAdditionalContext(
  pluginInstructions: ReadonlyArray<PluginInstructionEntry> | undefined,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const chunks = chunkPluginInstructionsForCodex(pluginInstructions);
  if (chunks.length === 0) return {};
  const width = Math.max(2, String(chunks.length).length);
  return Object.fromEntries(
    chunks.map((chunk, index) => [
      `t3_code_plugin_instructions_${String(index + 1).padStart(width, "0")}`,
      { kind: "application" as const, value: chunk },
    ]),
  );
}

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: T3CodeToolAvailability): string =>
  [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  readonly pluginInstructions?: ReadonlyArray<PluginInstructionEntry> | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  const { pluginInstructions, ...runtimeInfo } = runtime;
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      t3CodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtimeInfo }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
    ...buildCodexPluginAdditionalContext(pluginInstructions),
  };
}
