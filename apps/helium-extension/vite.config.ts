import { defineConfig } from "vite-plus";

export default defineConfig({
  // Extension pages load scripts relative to the extension root.
  base: "./",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "chrome125",
    modulePreload: { polyfill: false },
    rolldownOptions: {
      input: { background: "src/background.ts", popup: "popup.html" },
      output: {
        entryFileNames: "[name].js",
        chunkFileNames: "[name].js",
        assetFileNames: "[name][extname]",
      },
    },
  },
});
