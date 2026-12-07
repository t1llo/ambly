import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import type * as Path from "effect/Path";

// Local fork: never auto-download chrome-headless-shell unless the user explicitly opts in.
export const PREVIEW_BROWSER_EXECUTABLE_ENV = "T3CODE_SERVER_BROWSER_EXECUTABLE";
export const PREVIEW_BROWSER_ALLOW_DOWNLOAD_ENV = "T3CODE_SERVER_BROWSER_ALLOW_DOWNLOAD";

export function allowPreviewBrowserDownload(env: NodeJS.ProcessEnv, explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  const raw = env[PREVIEW_BROWSER_ALLOW_DOWNLOAD_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

export function configuredBrowserExecutable(env: NodeJS.ProcessEnv): string | undefined {
  const value = env[PREVIEW_BROWSER_EXECUTABLE_ENV]?.trim();
  return value ? value : undefined;
}

export function isExecutableFile(
  fs: FileSystem.FileSystem,
  platform: NodeJS.Platform,
  filePath: string,
): Effect.Effect<boolean> {
  return fs.stat(filePath).pipe(
    Effect.map(
      (info) => info.type === "File" && (platform === "win32" || (info.mode & 0o111) !== 0),
    ),
    Effect.orElseSucceed(() => false),
  );
}

const DARWIN_APP_EXECUTABLES = [
  "Helium.app/Contents/MacOS/Helium",
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Chromium.app/Contents/MacOS/Chromium",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
] as const;

const LINUX_EXECUTABLE_NAMES = [
  "helium",
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
] as const;

const WINDOWS_APP_EXECUTABLES = [
  "Helium\\Application\\chrome.exe",
  "Google\\Chrome\\Application\\chrome.exe",
  "Chromium\\Application\\chrome.exe",
  "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
] as const;

export function localBrowserCandidates(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  path: Path.Path,
): ReadonlyArray<string> {
  if (platform === "darwin") {
    const roots = ["/Applications"];
    const home = env.HOME?.trim();
    if (home) roots.push(path.join(home, "Applications"));
    return roots.flatMap((root) =>
      DARWIN_APP_EXECUTABLES.map((relative) => path.join(root, relative)),
    );
  }
  if (platform === "linux") {
    const pathDirs = (env.PATH ?? "")
      .split(":")
      .map((dir) => dir.trim())
      .filter((dir) => dir.length > 0);
    const dirs = Array.from(new Set([...pathDirs, "/usr/local/bin", "/usr/bin", "/snap/bin"]));
    return LINUX_EXECUTABLE_NAMES.flatMap((name) => dirs.map((dir) => path.join(dir, name)));
  }
  if (platform === "win32") {
    const roots = Array.from(
      new Set(
        [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA]
          .map((dir) => dir?.trim() ?? "")
          .filter((dir) => dir.length > 0),
      ),
    );
    return roots.flatMap((root) =>
      WINDOWS_APP_EXECUTABLES.map((relative) => path.join(root, relative)),
    );
  }
  return [];
}

export const findLocalBrowserExecutable = Effect.fn("PreviewBrowser.findLocalBrowserExecutable")(
  function* (input: {
    readonly platform: NodeJS.Platform;
    readonly env: NodeJS.ProcessEnv;
    readonly fs: FileSystem.FileSystem;
    readonly path: Path.Path;
  }) {
    for (const candidate of localBrowserCandidates(input.platform, input.env, input.path)) {
      if (yield* isExecutableFile(input.fs, input.platform, candidate)) {
        return Option.some(candidate);
      }
    }
    return Option.none<string>();
  },
);

export function missingBrowserDetail(configuredPath?: string): string {
  if (configuredPath) {
    return `Configured ${PREVIEW_BROWSER_EXECUTABLE_ENV} ("${configuredPath}") was not found or is not executable.`;
  }
  return `Automatic download is disabled and no local Chrome, Chromium, or Helium executable was found. Install one, set ${PREVIEW_BROWSER_EXECUTABLE_ENV} to a browser binary, or set ${PREVIEW_BROWSER_ALLOW_DOWNLOAD_ENV}=1 to allow downloading chrome-headless-shell.`;
}
