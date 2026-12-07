// Every value differs from the official T3 Code so both apps install side by side.
export const AMBLY_APP_NAME = "Ambly";
export const AMBLY_BUNDLE_ID = "dev.t1llo.ambly";
export const AMBLY_DEV_BUNDLE_ID = "dev.t1llo.ambly.dev";
export const AMBLY_URL_SCHEME = "ambly";
export const AMBLY_DEV_URL_SCHEME = "ambly-dev";
export const AMBLY_USER_DATA_DIR = "ambly";
export const AMBLY_DEV_USER_DATA_DIR = "ambly-dev";
export const AMBLY_HOME_DIR = ".ambly";
export const AMBLY_HOME_ENV = "AMBLY_HOME";
export const AMBLY_CLI_NAME = "ambly";
export const AMBLY_CLI_ALIAS = "amb";
export const AMBLY_LAUNCHD_LABEL = "dev.t1llo.ambly.service";
export const AMBLY_CACHE_DIR = "ambly";

export const T3_CODE_HOME_DIR = ".t3";

const trimmed = (value: string | undefined) => {
  const next = value?.trim();
  return next ? next : undefined;
};

const withoutTrailingSeparators = (value: string) => value.replace(/[\\/]+$/u, "");

/** True when `path` is the official app's home (`~/.t3`) or inside it. */
export function isT3CodeHomePath(path: string, homeDirectory: string): boolean {
  const target = withoutTrailingSeparators(path.replace(/^~(?=$|[\\/])/u, homeDirectory));
  const t3Home = withoutTrailingSeparators(
    `${withoutTrailingSeparators(homeDirectory)}/${T3_CODE_HOME_DIR}`,
  );
  const variants = [t3Home, t3Home.replaceAll("/", "\\")];
  return variants.some(
    (root) => target === root || target.startsWith(`${root}/`) || target.startsWith(`${root}\\`),
  );
}

/** `AMBLY_HOME` wins; an inherited `T3CODE_HOME` is honored unless it points at T3 Code's own home. */
export function resolveAmblyHomeOverride(input: {
  readonly amblyHome: string | undefined;
  readonly t3Home: string | undefined;
  readonly homeDirectory: string;
}): string | undefined {
  const amblyHome = trimmed(input.amblyHome);
  if (amblyHome) return amblyHome;
  const t3Home = trimmed(input.t3Home);
  return t3Home && !isT3CodeHomePath(t3Home, input.homeDirectory) ? t3Home : undefined;
}
