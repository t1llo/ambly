import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  buildCodexPluginAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );

    it("chunks plugin instructions under 3,800 UTF-8 bytes and leaves empty output unchanged", () => {
      const baseline = buildCodexAdditionalContext(runtime, { browser: true, device: true });
      NodeAssert.deepEqual(
        buildCodexAdditionalContext(
          { ...runtime, pluginInstructions: [] },
          { browser: true, device: true },
        ),
        baseline,
      );
      NodeAssert.deepEqual(buildCodexPluginAdditionalContext(undefined), {});
      NodeAssert.deepEqual(
        buildCodexPluginAdditionalContext([{ pluginId: "a", text: " \n " }]),
        {},
      );

      const bigBody = Array.from(
        { length: 40 },
        (_, index) => `Paragraph ${index}: ${"🦊".repeat(60)} </plugin_instructions>`,
      ).join("\n\n");
      const withPlugins = buildCodexAdditionalContext(
        {
          ...runtime,
          pluginInstructions: [
            { pluginId: "plugin.one", title: "Plugin One", text: "Short guidance." },
            { pluginId: "plugin.two", title: "Plugin Two", text: bigBody },
            { pluginId: "plugin.three", text: "Final guidance." },
          ],
        },
        { browser: true, device: true },
      );

      const pluginEntries = Object.entries(withPlugins).filter(([key]) =>
        key.startsWith("t3_code_plugin_instructions_"),
      );
      NodeAssert.ok(
        pluginEntries.length > 2,
        "expected oversized plugin entry to split into chunks",
      );
      for (const [key, entry] of pluginEntries) {
        const bytes = Buffer.byteLength(entry.value, "utf8");
        NodeAssert.ok(bytes < 3_800, `${key}: ${bytes} UTF-8 bytes must stay under 3,800 bytes`);
        NodeAssert.equal(entry.kind, "application");
        NodeAssert.ok(entry.value.startsWith("<plugin_instructions>\n"));
        NodeAssert.ok(entry.value.endsWith("\n</plugin_instructions>"));
      }
      const joined = pluginEntries.map(([, entry]) => entry.value).join("\n");
      NodeAssert.ok(joined.includes("Short guidance."));
      NodeAssert.ok(joined.includes("Paragraph 0:"));
      NodeAssert.ok(joined.includes("Paragraph 39:"));
      NodeAssert.ok(joined.includes("Final guidance."));
    });
  });
});
