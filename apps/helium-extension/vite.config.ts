/// <reference types="node" />
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { defineConfig, type Plugin } from "vite-plus";

const collectSourceFiles = (dir: string, out: string[]) => {
  if (!NodeFS.existsSync(dir)) return;
  for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out);
    } else if (entry.isFile() && !entry.name.endsWith(".test.ts")) {
      out.push(fullPath);
    }
  }
};

const computeBuildHash = (rootDir: string): string => {
  const hash = NodeCrypto.createHash("sha256");
  const files: string[] = [];
  collectSourceFiles(NodePath.join(rootDir, "src"), files);
  const manifestPath = NodePath.join(rootDir, "public", "manifest.json");
  if (NodeFS.existsSync(manifestPath)) files.push(manifestPath);
  const popupPath = NodePath.join(rootDir, "popup.html");
  if (NodeFS.existsSync(popupPath)) files.push(popupPath);

  files.sort((a, b) => {
    const relA = NodePath.relative(rootDir, a).split(NodePath.sep).join("/");
    const relB = NodePath.relative(rootDir, b).split(NodePath.sep).join("/");
    return relA.localeCompare(relB);
  });

  for (const file of files) {
    const rel = NodePath.relative(rootDir, file).split(NodePath.sep).join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(NodeFS.readFileSync(file));
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
};

// chrome.scripting.executeScript({ files: ["pageAgent.js"] }) evaluates classic scripts,
// so pageAgent.js must remain completely self-contained with zero ES module imports.
const extensionBundlePlugin = (hash: string): Plugin => ({
  name: "ambly:extension-bundle",
  apply: "build",
  generateBundle(_options, bundle) {
    const pageAgent = bundle["pageAgent.js"];
    if (pageAgent?.type === "chunk" && pageAgent.imports.length > 0) {
      this.error(
        `pageAgent.js must have zero runtime imports for chrome.scripting.executeScript, found: ${pageAgent.imports.join(", ")}`,
      );
    }
    this.emitFile({
      type: "asset",
      fileName: "bundle-meta.json",
      source: `${JSON.stringify({ bundleHash: hash })}\n`,
    });
  },
});

const buildHash = computeBuildHash(import.meta.dirname);

export default defineConfig({
  // Extension pages load scripts relative to the extension root.
  base: "./",
  define: {
    __AMBLY_EXT_BUILD_HASH__: JSON.stringify(buildHash),
  },
  plugins: [extensionBundlePlugin(buildHash)],
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome125",
    modulePreload: { polyfill: false },
    rolldownOptions: {
      input: {
        background: "src/background.ts",
        popup: "popup.html",
        pageAgent: "src/pageAgent.ts",
      },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
