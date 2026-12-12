const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");

const workflow = readFileSync(join(__dirname, "..", "workflows", "ambly-release.yml"), "utf8");

function parseJobs(source) {
  const body = source.split(/^jobs:\n/m)[1];
  assert.ok(body, "workflow must define jobs");
  const found = {};
  for (const block of body.split(/^(?=  [\w-]+:\n)/m)) {
    const name = /^  ([\w-]+):\n/.exec(block)?.[1];
    if (name) found[name] = block;
  }
  return found;
}

const steps = (block) => block.split(/^ {6}- /m).slice(1);
const runsWorkspaceInstall = (block) =>
  /setup-vp@|setup-ci-deps|\b(?:vp|pnpm|npm|npx) /.test(block);

test("ambly-release.yml triggers only on manual workflow_dispatch", () => {
  const onBlock = workflow.split(/^on:\n/m)[1].split(/^\S/m)[0];
  assert.match(onBlock, /^  workflow_dispatch:\n/m);
  for (const forbidden of [
    "push:",
    "pull_request:",
    "pull_request_target:",
    "schedule:",
    "workflow_call:",
    "workflow_run:",
  ]) {
    assert.ok(!onBlock.includes(forbidden), `must not trigger on ${forbidden}`);
  }
});

test("ambly-release.yml pins every external action to a full 40-char commit SHA", () => {
  const usesMatches = [...workflow.matchAll(/^\s+(?:-\s+)?uses:\s+([^\s#]+)/gm)].map((m) => m[1]);
  assert.ok(usesMatches.length > 0, "expected uses entries");
  for (const ref of usesMatches) {
    if (ref.startsWith("./")) continue;
    assert.match(
      ref,
      /^[^@]+@[0-9a-f]{40}$/,
      `external action must be pinned to a full commit SHA: ${ref}`,
    );
  }
});

test("ambly-release.yml denies permissions by default and grants contents: write only to publish_release", () => {
  assert.match(workflow, /^permissions: \{\}$/m);
  const allJobs = parseJobs(workflow);
  assert.deepEqual(Object.keys(allJobs), [
    "preflight",
    "build_bundle",
    "build_macos",
    "prepare_release",
    "publish_release",
  ]);

  for (const [name, block] of Object.entries(allJobs)) {
    const headerWithoutComments = block.split(/^    steps:\n/m)[0].replace(/^\s*#.*$/gm, "");
    assert.match(
      headerWithoutComments,
      /^    permissions:\n/m,
      `${name} must declare explicit permissions`,
    );
    const hasWrite = /\b(?:contents:\s*write|write-all)\b/.test(headerWithoutComments);
    if (name === "publish_release") {
      assert.ok(hasWrite, "publish_release must declare contents: write");
      assert.ok(
        !runsWorkspaceInstall(block),
        "publish_release must not run workspace package installs",
      );
      // Every node invocation in publish_release must strip GITHUB_TOKEN from env.
      const nodeLines = block
        .split("\n")
        .filter((line) => !/^\s*#/.test(line) && /\bnode\s+/.test(line));
      assert.ok(nodeLines.length > 0, "expected pinned set-release-version node invocation");
      for (const line of nodeLines) {
        assert.match(
          line,
          /env -u GITHUB_TOKEN node /,
          `publish_release must invoke node without GITHUB_TOKEN: ${line}`,
        );
      }
    } else {
      assert.ok(!hasWrite, `${name} must not have write permissions`);
    }
  }
});

test("every job enforces immutable owner, branch, repository, and workflow_dispatch guards", () => {
  const allJobs = parseJobs(workflow);
  for (const [name, block] of Object.entries(allJobs)) {
    const header = block.split(/^    steps:\n/m)[0];
    assert.match(header, /github\.event_name == 'workflow_dispatch'/, `${name} guards event_name`);
    assert.match(header, /github\.actor == 't1llo'/, `${name} guards actor`);
    assert.match(header, /github\.actor_id == '44188890'/, `${name} guards immutable actor_id`);
    assert.match(header, /github\.triggering_actor == 't1llo'/, `${name} guards triggering_actor`);
    assert.match(header, /github\.ref == 'refs\/heads\/main'/, `${name} guards ref`);
    assert.match(header, /github\.ref_type == 'branch'/, `${name} guards ref_type`);
    assert.match(header, /github\.repository == 't1llo\/ambly'/, `${name} guards repository`);
    assert.match(
      header,
      /github\.repository_owner_id == '44188890'/,
      `${name} guards immutable repository_owner_id`,
    );
  }
});

test("preflight verifies ambly-release environment protection and rejects repo-level signing secrets", () => {
  const { preflight } = parseJobs(workflow);
  assert.doesNotMatch(preflight.split(/^    steps:\n/m)[0], /^    environment:/m);
  assert.match(preflight, /REPO_CSC_LINK: \$\{\{ secrets\.CSC_LINK \}\}/);
  assert.match(preflight, /environments\/ambly-release/);
  assert.match(preflight, /required_reviewers/);
  assert.match(preflight, /deployment-branch-policies/);
  assert.match(preflight, /\.branch_policies\[0\]\.name == "main"/);
});

test("build_macos restores zero caches, isolates non-extractable signing keys, and cleans up", () => {
  const { build_macos, publish_release } = parseJobs(workflow);
  assert.match(build_macos, /^    environment: ambly-release$/m);
  assert.match(publish_release, /^    environment: ambly-release$/m);

  // Signing runner must never restore GitHub Actions caches or call setup-ci-deps.
  assert.doesNotMatch(build_macos, /actions\/cache/);
  assert.doesNotMatch(build_macos, /setup-ci-deps/);

  // Signing secrets must never be defined at job-level env on build_macos.
  assert.doesNotMatch(build_macos.split(/^    steps:\n/m)[0], /secrets\./);

  const macSteps = steps(build_macos);
  const cscSteps = macSteps.filter((step) => /secrets\.CSC_/.test(step));
  assert.equal(
    cscSteps.length,
    1,
    "CSC_LINK and CSC_KEY_PASSWORD must be scoped to keychain import only",
  );
  assert.match(cscSteps[0], /name: Create ephemeral signing keychain/);
  assert.match(cscSteps[0], /shell: \/bin\/bash --noprofile --norc -p -euo pipefail \{0\}/);
  assert.match(cscSteps[0], /export PATH="\/usr\/bin:\/bin:\/usr\/sbin:\/sbin"/);
  assert.match(cscSteps[0], /-x \\/);

  const cleanupSteps = macSteps.filter((step) => /name: Cleanup ephemeral keychain/.test(step));
  assert.equal(cleanupSteps.length, 1);
  assert.match(cleanupSteps[0], /if: always\(\)/);
  assert.match(cleanupSteps[0], /security delete-keychain/);

  // Verify step must not call codesign on the unsigned DMG wrapper itself.
  assert.doesNotMatch(build_macos, /codesign --verify[^"\n]*"\$dmg"/);
});

test("prepare_release checks out before downloading explicit per-arch artifacts", () => {
  const { prepare_release } = parseJobs(workflow);
  const jobSteps = steps(prepare_release);
  const checkoutIdx = jobSteps.findIndex((step) => step.includes("actions/checkout@"));
  const firstDownloadIdx = jobSteps.findIndex((step) =>
    step.includes("actions/download-artifact@"),
  );
  assert.ok(checkoutIdx !== -1 && firstDownloadIdx !== -1);
  assert.ok(
    checkoutIdx < firstDownloadIdx,
    "actions/checkout must run before actions/download-artifact so it never wipes downloaded files",
  );
  assert.doesNotMatch(prepare_release, /pattern:\s+ambly-desktop-mac-\*/);
  assert.match(prepare_release, /name:\s+ambly-desktop-mac-arm64/);
  assert.match(prepare_release, /name:\s+ambly-desktop-mac-x64/);
});

test("every checkout step drops credentials immediately", () => {
  const allJobs = parseJobs(workflow);
  for (const [name, block] of Object.entries(allJobs)) {
    const jobSteps = steps(block);
    for (let i = 0; i < jobSteps.length; i += 1) {
      if (jobSteps[i].includes("actions/checkout@")) {
        assert.match(
          jobSteps[i + 1] ?? "",
          /uses: \.\/\.github\/actions\/drop-checkout-credentials/,
          `${name} step ${i} must immediately drop checkout credentials`,
        );
      }
    }
  }
});

test("no shell run step interpolates GitHub expressions directly", () => {
  const allJobs = parseJobs(workflow);
  for (const [name, block] of Object.entries(allJobs)) {
    for (const step of steps(block)) {
      const runIndex = step.indexOf("\n        run:");
      if (runIndex === -1) continue;
      const runBody = step.slice(runIndex);
      assert.doesNotMatch(
        runBody,
        /\$\{\{/,
        `${name} contains a GitHub expression inside a shell run block; pass values via env instead`,
      );
    }
  }
});
