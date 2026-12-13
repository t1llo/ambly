// Builds the signed Ambly dmg with the t1llo/ambly update feed, then publishes it as a GitHub release.
// Usage: node scripts/ambly-release.ts [--build-only]
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Standalone local release CLI script runs directly under Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const REPOSITORY = "t1llo/ambly";
const SIGN_IDENTITY = process.env.AMBLY_MAC_SIGN_IDENTITY?.trim() || "Ambly Local Signing";
const ARCH = "arm64";

const run = (command: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  NodeChildProcess.execFileSync(command, args, {
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
const succeeds = (command: string, args: ReadonlyArray<string>) => {
  try {
    NodeChildProcess.execFileSync(command, args, { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};

const buildOnly = process.argv.includes("--build-only");
const version: string = JSON.parse(
  NodeFS.readFileSync("apps/desktop/package.json", "utf8"),
).version;
const tag = `v${version}`;
const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
  encoding: "utf8",
}).trim();

if (!buildOnly) {
  if (succeeds("gh", ["release", "view", tag, "--repo", REPOSITORY])) {
    throw new Error(
      `${tag} is already released. Bump "version" in apps/desktop/package.json first.`,
    );
  }
  if (!succeeds("git", ["merge-base", "--is-ancestor", head, "origin/main"])) {
    throw new Error("Push HEAD to origin/main first so the release tag points at a public commit.");
  }
}

run(
  "node",
  ["scripts/build-desktop-artifact.ts", "--platform", "mac", "--target", "dmg", "--arch", ARCH],
  {
    T3CODE_DESKTOP_UPDATE_REPOSITORY: REPOSITORY,
    AMBLY_MAC_SIGN_IDENTITY: SIGN_IDENTITY,
  },
);

const dmg = NodePath.join("release", `Ambly-${version}-${ARCH}.dmg`);
const zip = NodePath.join("release", `Ambly-${version}-${ARCH}.zip`);
// The updater reads latest-mac.yml and installs from the zip; the blockmaps enable delta downloads.
const assets = [
  dmg,
  `${dmg}.blockmap`,
  zip,
  `${zip}.blockmap`,
  NodePath.join("release", "latest-mac.yml"),
];
const missing = assets.filter((asset) => !NodeFS.existsSync(asset));
if (missing.length > 0) throw new Error(`Build did not produce: ${missing.join(", ")}`);

if (buildOnly) {
  console.log(`Built ${dmg}`);
} else {
  run("gh", [
    "release",
    "create",
    tag,
    ...assets,
    "--repo",
    REPOSITORY,
    "--target",
    head,
    "--title",
    `Ambly ${version}`,
    "--generate-notes",
  ]);
}
