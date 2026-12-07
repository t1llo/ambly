import type { DiffColorScheme } from "@t3tools/contracts/settings";

import { notifyThemeSyntaxListeners } from "../themePalette";

export const VSCODE_DIFF_THEME_NAMES = {
  light: "light-plus",
  dark: "dark-plus",
} as const;

let appliedDiffColorScheme: DiffColorScheme = "red-green";

export function getAppliedDiffColorScheme(): DiffColorScheme {
  return appliedDiffColorScheme;
}

export function setAppliedDiffColorScheme(scheme: DiffColorScheme): void {
  if (appliedDiffColorScheme === scheme) return;
  appliedDiffColorScheme = scheme;
  notifyThemeSyntaxListeners();
}
