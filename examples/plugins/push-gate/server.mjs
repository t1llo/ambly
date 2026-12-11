import * as NodeCrypto from "node:crypto";

const MAX_RUNS_PER_PROJECT = 50;
const MAX_FINDINGS_PER_RUN = 50;
const MAX_OVERRIDES_PER_PROJECT = 30;
const MAX_AGENT_DIFF_CHARS = 12_000;
const LARGE_FILE_LINE_THRESHOLD = 1500;
const ZERO_GIT_SHA = "0000000000000000000000000000000000000000";

const STORAGE_RUNS_KEY = "runs";
const STORAGE_OVERRIDES_KEY = "overrides";

const LOCKFILE_NAMES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "poetry.lock",
  "gemfile.lock",
  "composer.lock",
]);

const BUILTIN_SECRET_RULES = [
  {
    id: "private-key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
    message: "Private key material detected in added diff lines.",
    suggestion: "Remove the private key from Git, rotate it, and load it from a secret manager.",
  },
  {
    id: "aws-access-key",
    pattern: /\bAKIA[0-9A-Z]{16}\b/,
    message: "AWS access key ID detected in diff.",
    suggestion: "Rotate the AWS credential immediately and inject it via environment variables.",
  },
  {
    id: "github-token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    message: "GitHub personal access token detected in diff.",
    suggestion: "Revoke the token in GitHub settings and use an environment secret instead.",
  },
  {
    id: "provider-api-key",
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-live-[A-Za-z0-9]{16,}|sk_live_[0-9A-Za-z]{16,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/,
    message: "Live API token detected in added diff lines.",
    suggestion: "Remove the live credential from source control and rotate the key.",
  },
  {
    id: "hardcoded-secret-assignment",
    pattern:
      /\b(?:api_?key|secret_?key|access_?token|private_?key|client_?secret)\b\s*[:=]\s*["'][A-Za-z0-9_\-/.+=]{16,}["']/i,
    ignorePattern: /(?:example|placeholder|changeme|dummy|sample|test[_-]|your[_-]|xxxx|redacted)/i,
    message: "Possible hardcoded secret or token literal in diff.",
    suggestion: "Move credentials out of committed files and read them from runtime configuration.",
  },
];

const DEBUGGER_PATTERNS = [
  {
    fileExt: /\.(?:[cm]?[jt]sx?)$/i,
    pattern: /^\s*debugger\s*;?\s*$/,
    message: "Accidental JavaScript debugger statement left in diff.",
    suggestion: "Remove the debugger statement before pushing.",
  },
  {
    fileExt: /\.py$/i,
    pattern: /^\s*(?:pdb\.set_trace\(\)|breakpoint\(\))\s*$/,
    message: "Python breakpoint left in diff.",
    suggestion: "Remove the interactive debugger call before pushing.",
  },
];

const FOCUSED_TEST_PATTERN = /\b(?:describe|it|test|suite)\.only\s*\(/;
const CONFLICT_MARKER_PATTERN = /^(?:<{7}(?:\s|$)|>{7}(?:\s|$))/;
const ENV_SECRET_FILE_PATTERN = /(?:^|\/)\.env(?:\.(?!example$|sample$|template$|dist$)[^/]+)?$/i;

function scopeKeyFor(projectId) {
  return projectId ? `project:${projectId}` : "global";
}

function nowIso() {
  return new Date().toISOString();
}

function normalizeSettings(raw) {
  const settings = raw && typeof raw === "object" ? raw : {};
  const gateMode =
    settings.gateMode === "block-any" || settings.gateMode === "advisory"
      ? settings.gateMode
      : "block-critical";
  const reviewEngine = settings.reviewEngine === "rules-only" ? "rules-only" : "agent-and-rules";
  const autoInstallGitHook = settings.autoInstallGitHook === true;
  const customRulesPrompt =
    typeof settings.customRulesPrompt === "string" ? settings.customRulesPrompt.trim() : "";
  const blockedPatterns =
    typeof settings.blockedPatterns === "string"
      ? settings.blockedPatterns
      : "PRIVATE KEY,AKIA,DO_NOT_PUSH";
  const previewViewportPreset =
    settings.previewViewportPreset === "desktop-wide" ||
    settings.previewViewportPreset === "mobile-review"
      ? settings.previewViewportPreset
      : "default";

  return {
    gateMode,
    reviewEngine,
    autoInstallGitHook,
    customRulesPrompt,
    blockedPatterns,
    previewViewportPreset,
  };
}

function parseBlockedPatterns(rawPatterns) {
  if (typeof rawPatterns !== "string" || rawPatterns.trim().length === 0) {
    return [];
  }
  const compiled = [];
  for (const part of rawPatterns.split(",")) {
    const token = part.trim();
    if (token.length === 0) continue;

    let regex = null;
    if (token.startsWith("/") && token.lastIndexOf("/") > 0) {
      const lastSlash = token.lastIndexOf("/");
      const source = token.slice(1, lastSlash);
      const flags = token.slice(lastSlash + 1);
      try {
        regex = new RegExp(source, flags);
      } catch {
        regex = null;
      }
    }

    const isHighRiskToken = /PRIVATE|SECRET|TOKEN|AKIA|DO_NOT_PUSH|PASSWORD|KEY|BLOCK/i.test(token);
    compiled.push({
      raw: token,
      regex,
      severity: isHighRiskToken ? "critical" : "warning",
    });
  }
  return compiled;
}

function parseUnifiedDiff(diffText) {
  const files = [];
  const fileMap = new Map();
  const addedLines = [];
  let currentFile = null;
  let newLineNo = 0;
  let totalAdditions = 0;
  let totalDeletions = 0;

  const ensureFile = (filePath) => {
    let entry = fileMap.get(filePath);
    if (!entry) {
      entry = { path: filePath, additions: 0, deletions: 0, binary: false };
      fileMap.set(filePath, entry);
      files.push(entry);
    }
    return entry;
  };

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith("diff --git ")) {
      currentFile = null;
      newLineNo = 0;
      continue;
    }
    if (rawLine.startsWith("+++ ")) {
      const target = rawLine.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else {
        const cleaned = target.startsWith("b/") ? target.slice(2) : target;
        currentFile = ensureFile(cleaned);
      }
      continue;
    }
    if (rawLine.startsWith("Binary files ")) {
      const match = /and b\/(.+) differ$/.exec(rawLine);
      if (match && match[1]) {
        const entry = ensureFile(match[1]);
        entry.binary = true;
      }
      continue;
    }
    if (rawLine.startsWith("@@ ")) {
      const match = /\+(\d+)(?:,\d+)?/.exec(rawLine);
      newLineNo = match ? Number.parseInt(match[1], 10) : 0;
      continue;
    }
    if (!currentFile) continue;

    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      const text = rawLine.slice(1);
      totalAdditions += 1;
      currentFile.additions += 1;
      addedLines.push({ file: currentFile.path, line: newLineNo || 1, text });
      newLineNo += 1;
      continue;
    }
    if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      totalDeletions += 1;
      currentFile.deletions += 1;
      continue;
    }
    if (rawLine.startsWith(" ")) {
      newLineNo += 1;
    }
  }

  return {
    files,
    addedLines,
    diffStats: {
      filesChanged: files.length,
      additions: totalAdditions,
      deletions: totalDeletions,
    },
  };
}

function analyzeDiff(parsed, settings) {
  const findings = [];
  const seenKeys = new Set();
  const customPatterns = parseBlockedPatterns(settings.blockedPatterns);

  const pushFinding = (finding) => {
    if (findings.length >= MAX_FINDINGS_PER_RUN) return;
    const dedupeKey = `${finding.severity}:${finding.file ?? ""}:${finding.line ?? 0}:${finding.message}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);
    findings.push(finding);
  };

  for (const fileEntry of parsed.files) {
    const baseName = fileEntry.path.split("/").pop()?.toLowerCase() ?? "";
    if (ENV_SECRET_FILE_PATTERN.test(fileEntry.path)) {
      pushFinding({
        severity: "critical",
        file: fileEntry.path,
        line: 1,
        message: "Environment file with potential secrets is included in the Git diff.",
        suggestion: "Add this file to .gitignore and keep only a template such as .env.example.",
      });
    }
    if (fileEntry.additions > LARGE_FILE_LINE_THRESHOLD && !LOCKFILE_NAMES.has(baseName)) {
      pushFinding({
        severity: "warning",
        file: fileEntry.path,
        line: 1,
        message: `Large addition (${fileEntry.additions} added lines) in a single file.`,
        suggestion:
          "Verify this file is not unintended generated output or consider splitting the change.",
      });
    }
  }

  for (const item of parsed.addedLines) {
    const { file, line, text } = item;

    if (CONFLICT_MARKER_PATTERN.test(text)) {
      pushFinding({
        severity: "critical",
        file,
        line,
        message: "Unresolved Git merge conflict marker found in diff.",
        suggestion: "Resolve the merge conflict completely before pushing.",
      });
    }

    let matchedBuiltinSecret = false;
    for (const rule of BUILTIN_SECRET_RULES) {
      if (!rule.pattern.test(text)) continue;
      if (rule.ignorePattern && rule.ignorePattern.test(text)) continue;
      matchedBuiltinSecret = true;
      pushFinding({
        severity: "critical",
        file,
        line,
        message: rule.message,
        suggestion: rule.suggestion,
      });
      break;
    }

    for (const pattern of customPatterns) {
      const matched = pattern.regex ? pattern.regex.test(text) : text.includes(pattern.raw);
      if (!matched) continue;
      // Avoid double-reporting the exact same line when a built-in secret detector already flagged it.
      if (matchedBuiltinSecret && pattern.severity === "critical") continue;
      pushFinding({
        severity: pattern.severity,
        file,
        line,
        message: `Matched blocked pattern "${pattern.raw}".`,
        suggestion:
          "Remove or replace the flagged text, or adjust blockedPatterns in Push Gate settings.",
      });
    }

    for (const dbg of DEBUGGER_PATTERNS) {
      if (dbg.fileExt.test(file) && dbg.pattern.test(text)) {
        pushFinding({
          severity: "warning",
          file,
          line,
          message: dbg.message,
          suggestion: dbg.suggestion,
        });
      }
    }

    if (/(?:test|spec)\.[cm]?[jt]sx?$/i.test(file) && FOCUSED_TEST_PATTERN.test(text)) {
      pushFinding({
        severity: "warning",
        file,
        line,
        message: "Focused test (.only) detected in test file.",
        suggestion: "Remove .only so the full test suite runs in CI.",
      });
    }
  }

  return findings;
}

function summarizeFindings(findings, diffStats, gateMode, overrideEntry) {
  const critical = findings.filter((f) => f.severity === "critical").length;
  const warning = findings.filter((f) => f.severity === "warning").length;
  const info = findings.filter((f) => f.severity === "info").length;

  if (overrideEntry) {
    return {
      decision: "allow",
      status: "overridden",
      summary: `Push approved via override (${critical} critical, ${warning} warning).`,
      counts: { critical, warning, info },
    };
  }

  let decision = "allow";
  let status = "approved";

  if (gateMode === "block-critical") {
    if (critical > 0) {
      decision = "block";
      status = "blocked";
    } else if (warning > 0) {
      decision = "warn";
      status = "warned";
    }
  } else if (gateMode === "block-any") {
    if (critical > 0 || warning > 0) {
      decision = "block";
      status = "blocked";
    }
  } else if (gateMode === "advisory") {
    if (critical > 0 || warning > 0) {
      decision = "warn";
      status = "warned";
    }
  }

  let summary;
  if (diffStats.filesChanged === 0 && findings.length === 0) {
    summary = "No diff changes to review; push is clear.";
  } else if (decision === "block") {
    summary = `Blocked: ${critical} critical, ${warning} warning finding${critical + warning === 1 ? "" : "s"} across ${diffStats.filesChanged} file${diffStats.filesChanged === 1 ? "" : "s"}.`;
  } else if (decision === "warn") {
    summary = `Passed with warnings: ${warning} warning${warning === 1 ? "" : "s"} (${critical} critical) across ${diffStats.filesChanged} file${diffStats.filesChanged === 1 ? "" : "s"}.`;
  } else {
    summary = `Clear: 0 blocking findings across ${diffStats.filesChanged} file${diffStats.filesChanged === 1 ? "" : "s"} (+${diffStats.additions}/-${diffStats.deletions}).`;
  }

  return {
    decision,
    status,
    summary,
    counts: { critical, warning, info },
  };
}

function formatDetails(run) {
  const lines = [
    `Branch: ${run.branch ?? "detached"} (${run.shortSha ?? "no-commit"})`,
    `Diff source: ${run.diffSource} (${run.diffStats.filesChanged} files, +${run.diffStats.additions}/-${run.diffStats.deletions})`,
    `Policy: ${run.gateMode} | Engine: ${run.reviewEngine}`,
  ];
  if (run.reviewThreadId) {
    lines.push(`Reviewer agent thread: ${run.reviewThreadId}`);
  }
  if (run.findings.length > 0) {
    lines.push("Top findings:");
    for (const finding of run.findings.slice(0, 5)) {
      const loc = finding.file
        ? `${finding.file}${finding.line ? `:${finding.line}` : ""}`
        : "workspace";
      lines.push(`- [${finding.severity}] ${loc}: ${finding.message}`);
    }
  }
  return lines.join("\n");
}

function buildReviewerPrompt(run, diffText, customRulesPrompt) {
  const clippedDiff =
    diffText.length > MAX_AGENT_DIFF_CHARS
      ? `${diffText.slice(0, MAX_AGENT_DIFF_CHARS)}\n... (diff truncated at ${MAX_AGENT_DIFF_CHARS} characters)`
      : diffText;

  const findingLines =
    run.findings.length > 0
      ? run.findings
          .slice(0, 12)
          .map(
            (f) =>
              `- [${f.severity}] ${f.file ?? "workspace"}${f.line ? `:${f.line}` : ""}: ${f.message}`,
          )
          .join("\n")
      : "- None from deterministic scanner.";

  const sections = [
    `You are the Push Gate pre-push reviewer for branch \`${run.branch ?? "detached"}\` (${run.shortSha ?? "HEAD"}).`,
    `Diff stats: ${run.diffStats.filesChanged} files changed (+${run.diffStats.additions} / -${run.diffStats.deletions}), source: ${run.diffSource}.`,
    "",
    "Deterministic rule findings already captured:",
    findingLines,
  ];

  if (customRulesPrompt) {
    sections.push("", "Project custom review rules:", customRulesPrompt);
  }

  sections.push(
    "",
    "Review the diff below for security bugs, logic regressions, accidental debug leftovers, and missing edge-case handling. Respond with a concise verdict (`APPROVE`, `WARN`, or `BLOCK`) followed by bullet-point findings with file paths and concrete fixes.",
    "",
    "```diff",
    clippedDiff,
    "```",
  );

  return sections.join("\n");
}

export function activate(host) {
  const activeRunsByScope = new Map();
  const reviewThreadIndex = new Map();

  async function loadStoredRuns(projectId) {
    const key = scopeKeyFor(projectId);
    const stored = await host.storage.get(STORAGE_RUNS_KEY, key);
    return Array.isArray(stored) ? stored : [];
  }

  async function loadMergedRuns(projectId) {
    const key = scopeKeyFor(projectId);
    const stored = await loadStoredRuns(projectId);
    const live = activeRunsByScope.get(key);
    if (!live || live.size === 0) return stored;

    const merged = new Map();
    for (const run of stored) {
      merged.set(run.id, run);
    }
    for (const run of live.values()) {
      merged.set(run.id, run);
    }
    return Array.from(merged.values())
      .sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")))
      .slice(0, MAX_RUNS_PER_PROJECT);
  }

  async function saveRun(projectId, run) {
    const key = scopeKeyFor(projectId);
    let live = activeRunsByScope.get(key);
    if (run.status === "running" || run.reviewerAgent?.status === "running") {
      if (!live) {
        live = new Map();
        activeRunsByScope.set(key, live);
      }
      live.set(run.id, run);
    } else if (live) {
      live.delete(run.id);
      if (live.size === 0) {
        activeRunsByScope.delete(key);
      }
    }

    const existing = await loadStoredRuns(projectId);
    const filtered = existing.filter((entry) => entry.id !== run.id);
    const next = [run, ...filtered]
      .sort((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")))
      .slice(0, MAX_RUNS_PER_PROJECT);

    await host.storage.set(STORAGE_RUNS_KEY, next, key);
    if (run.reviewThreadId) {
      reviewThreadIndex.set(run.reviewThreadId, { projectId, runId: run.id });
    }
    syncProjectBadge(projectId, next);
    return next;
  }

  async function loadOverrides(projectId) {
    const key = scopeKeyFor(projectId);
    const stored = await host.storage.get(STORAGE_OVERRIDES_KEY, key);
    return stored && typeof stored === "object" && !Array.isArray(stored) ? { ...stored } : {};
  }

  async function saveOverride(projectId, headSha, entry) {
    const key = scopeKeyFor(projectId);
    const overrides = await loadOverrides(projectId);
    overrides[headSha] = entry;
    const entries = Object.entries(overrides)
      .sort((a, b) => String(b[1]?.approvedAt ?? "").localeCompare(String(a[1]?.approvedAt ?? "")))
      .slice(0, MAX_OVERRIDES_PER_PROJECT);
    await host.storage.set(STORAGE_OVERRIDES_KEY, Object.fromEntries(entries), key);
  }

  function syncProjectBadge(projectId, runs) {
    if (!projectId) return;
    const badgeId = `project:${projectId}`;
    if (!Array.isArray(runs) || runs.length === 0) {
      host.ui.removeBadge(badgeId);
      return;
    }

    const runningCount = runs.filter(
      (r) => r.status === "running" || r.reviewerAgent?.status === "running",
    ).length;
    if (runningCount > 0) {
      host.ui.setBadge({
        id: badgeId,
        targetKind: "project",
        targetId: projectId,
        label: runningCount > 1 ? `Reviewing (${runningCount})` : "Reviewing",
        tone: "info",
        icon: "radar",
      });
      return;
    }

    const latest = runs[0];
    if (latest.status === "blocked") {
      const count = latest.counts?.critical || latest.findings?.length || 1;
      host.ui.setBadge({
        id: badgeId,
        targetKind: "project",
        targetId: projectId,
        label: `Blocked (${count})`,
        tone: "danger",
        icon: "shield-x",
      });
    } else if (latest.status === "warned") {
      const count = latest.findings?.length || 1;
      host.ui.setBadge({
        id: badgeId,
        targetKind: "project",
        targetId: projectId,
        label: `Warn (${count})`,
        tone: "warning",
        icon: "shield-alert",
      });
    } else {
      host.ui.setBadge({
        id: badgeId,
        targetKind: "project",
        targetId: projectId,
        label: latest.status === "overridden" ? "Override" : "Clear",
        tone: "success",
        icon: "shield-check",
      });
    }
  }

  function emitReviewUpdate(projectId, run, runs) {
    host.events.emit(
      "review-updated",
      {
        projectId: projectId ?? null,
        run,
        activeReviewCount: runs.filter(
          (r) => r.status === "running" || r.reviewerAgent?.status === "running",
        ).length,
        blockedCount: runs.filter((r) => r.status === "blocked").length,
      },
      projectId ? { projectId } : undefined,
    );
  }

  async function collectGitContext(cwd, refs, initiator) {
    const inside = await host.git.runGit(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") {
      return {
        isGitRepo: false,
        branch: null,
        headSha: null,
        shortSha: null,
        diffSource: "not-a-git-repo",
        diffText: "",
      };
    }

    const [branchRes, headRes] = await Promise.all([
      host.git.runGit(cwd, ["symbolic-ref", "--short", "HEAD"]),
      host.git.runGit(cwd, ["rev-parse", "HEAD"]),
    ]);
    const headSha = headRes.exitCode === 0 ? headRes.stdout.trim() || null : null;
    const shortSha = headSha ? headSha.slice(0, 7) : null;
    const branch =
      branchRes.exitCode === 0 && branchRes.stdout.trim().length > 0
        ? branchRes.stdout.trim()
        : shortSha;

    const candidates = [];
    if (Array.isArray(refs) && refs.length > 0) {
      const primaryRef = refs.find((ref) => ref && ref.localSha && ref.localSha !== ZERO_GIT_SHA);
      if (primaryRef) {
        if (primaryRef.remoteSha && primaryRef.remoteSha !== ZERO_GIT_SHA) {
          candidates.push({
            source: "push-refs",
            args: ["diff", "--unified=0", `${primaryRef.remoteSha}..${primaryRef.localSha}`],
          });
        } else {
          candidates.push({
            source: "push-new-branch",
            args: ["diff", "--unified=0", `${primaryRef.localSha}~1..${primaryRef.localSha}`],
          });
        }
      }
    }

    const isActualPush = initiator === "git-hook" || initiator === "ui";
    candidates.push({
      source: "upstream-range",
      args: ["diff", "--unified=0", "@{u}...HEAD"],
    });
    if (!isActualPush) {
      candidates.push(
        { source: "staged", args: ["diff", "--unified=0", "--cached"] },
        { source: "working-tree", args: ["diff", "--unified=0"] },
      );
    }
    candidates.push(
      { source: "last-commit", args: ["diff", "--unified=0", "HEAD~1..HEAD"] },
      { source: "head-commit", args: ["show", "--unified=0", "--format=", "HEAD"] },
    );

    let diffText = "";
    let diffSource = "clean";
    for (const candidate of candidates) {
      const result = await host.git.runGit(cwd, candidate.args);
      if (result.exitCode === 0 && result.stdout.trim().length > 0) {
        diffText = result.stdout;
        diffSource = candidate.source;
        break;
      }
    }

    return {
      isGitRepo: true,
      branch,
      headSha,
      shortSha,
      diffSource,
      diffText,
    };
  }

  async function maybeLaunchReviewerAgent(projectId, run, diffText, settings) {
    if (settings.reviewEngine !== "agent-and-rules") {
      return { status: "disabled", reason: "Deterministic rules only mode." };
    }
    if (!projectId || !host.isActiveForProject(projectId)) {
      return { status: "skipped", reason: "No scoped project context for reviewer agent." };
    }
    if (run.diffStats.filesChanged === 0) {
      return { status: "skipped", reason: "No diff changes to send to reviewer agent." };
    }

    const project = await host.orchestration.getProject(projectId);
    if (!project || !project.defaultModelSelection) {
      return {
        status: "skipped",
        reason: "No default project model configured; completed deterministic rules review.",
      };
    }

    try {
      const branchLabel = run.branch ?? run.shortSha ?? "workspace";
      const prompt = buildReviewerPrompt(run, diffText, settings.customRulesPrompt);
      const launched = await host.orchestration.launchThread({
        projectId,
        title: `Push Gate Review: ${branchLabel}`,
        prompt,
        workspaceStrategy: { type: "root" },
      });

      const threadId = launched && typeof launched === "object" ? launched.threadId : undefined;
      if (typeof threadId === "string" && threadId.length > 0) {
        host.ui.setBadge({
          id: `reviewer:${threadId}`,
          targetKind: "thread",
          targetId: threadId,
          label: "Reviewer",
          tone: "info",
          icon: "shield-check",
        });
        return {
          status: "running",
          threadId,
          summary: "Reviewer agent inspecting diff...",
          updatedAt: nowIso(),
        };
      }
      return { status: "skipped", reason: "Reviewer thread did not return a thread ID." };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      host.log.info("Push Gate reviewer agent unavailable; falling back to deterministic rules.", {
        projectId,
        reason,
      });
      return {
        status: "unavailable",
        reason,
        updatedAt: nowIso(),
      };
    }
  }

  async function resolveWorkspaceCwd(projectId, threadId, explicitCwd) {
    if (typeof explicitCwd === "string" && explicitCwd.trim().length > 0) {
      return explicitCwd;
    }
    if (threadId) {
      const thread = await host.orchestration.getThread(threadId);
      if (thread && typeof thread === "object" && typeof thread.worktreePath === "string") {
        return thread.worktreePath;
      }
    }
    if (projectId) {
      const project = await host.orchestration.getProject(projectId);
      if (project && typeof project.workspaceRoot === "string") {
        return project.workspaceRoot;
      }
    }
    return null;
  }

  async function executeReview(input) {
    const projectId = input.projectId ?? null;
    const settings = normalizeSettings(host.getSettings(projectId));
    const effectiveEngine =
      input.modeOverride === "rules-only" || input.modeOverride === "agent-and-rules"
        ? input.modeOverride
        : settings.reviewEngine;
    const effectiveSettings = { ...settings, reviewEngine: effectiveEngine };

    const runId = NodeCrypto.randomUUID();
    const startedAt = nowIso();
    let run = {
      id: runId,
      projectId,
      cwd: input.cwd,
      branch: input.branch ?? null,
      remote: input.remote ?? null,
      headSha: null,
      shortSha: null,
      initiator: input.initiator ?? "manual",
      gateMode: effectiveSettings.gateMode,
      reviewEngine: effectiveSettings.reviewEngine,
      status: "running",
      decision: "allow",
      summary: "Scanning Git diff...",
      diffSource: "pending",
      diffStats: { filesChanged: 0, additions: 0, deletions: 0 },
      files: [],
      findings: [],
      counts: { critical: 0, warning: 0, info: 0 },
      reviewThreadId: undefined,
      reviewerAgent: null,
      override: null,
      startedAt,
      completedAt: null,
    };

    input.emitProgress?.("Push Gate: collecting Git diff...");
    let runs = await saveRun(projectId, run);
    emitReviewUpdate(projectId, run, runs);

    const gitCtx = await collectGitContext(input.cwd, input.refs, input.initiator);
    const parsed = parseUnifiedDiff(gitCtx.diffText);
    input.emitProgress?.(
      `Push Gate: scanning ${parsed.diffStats.filesChanged} file(s) (+${parsed.diffStats.additions}/-${parsed.diffStats.deletions})...`,
    );

    const findings = gitCtx.isGitRepo ? analyzeDiff(parsed, effectiveSettings) : [];
    const overrides = await loadOverrides(projectId);
    const overrideEntry = gitCtx.headSha ? (overrides[gitCtx.headSha] ?? null) : null;
    const verdict = summarizeFindings(
      findings,
      parsed.diffStats,
      effectiveSettings.gateMode,
      overrideEntry,
    );

    run = {
      ...run,
      branch: gitCtx.branch ?? input.branch ?? null,
      headSha: gitCtx.headSha,
      shortSha: gitCtx.shortSha,
      diffSource: gitCtx.diffSource,
      diffStats: parsed.diffStats,
      files: parsed.files.slice(0, 30),
      findings,
      counts: verdict.counts,
      decision: verdict.decision,
      status: verdict.status,
      summary: gitCtx.isGitRepo
        ? verdict.summary
        : "Workspace is not a Git repository; skipped diff scan.",
      override: overrideEntry,
      completedAt: nowIso(),
    };

    const reviewerAgent = await maybeLaunchReviewerAgent(
      projectId,
      run,
      gitCtx.diffText,
      effectiveSettings,
    );
    run = {
      ...run,
      reviewerAgent,
      reviewThreadId: reviewerAgent?.threadId,
    };

    runs = await saveRun(projectId, run);
    emitReviewUpdate(projectId, run, runs);
    input.emitProgress?.(`Push Gate: ${run.summary}`);

    return {
      run,
      runs,
      pushGateResult: {
        decision: run.decision,
        summary: run.summary,
        details: formatDetails(run),
        ...(run.reviewThreadId ? { reviewThreadId: run.reviewThreadId } : {}),
        findings: run.findings,
      },
    };
  }

  async function maybeAutoInstallHookForProject(projectId) {
    if (!projectId || !host.isActiveForProject(projectId)) return;
    const settings = normalizeSettings(host.getSettings(projectId));
    if (!settings.autoInstallGitHook) return;
    const project = await host.orchestration.getProject(projectId);
    if (!project?.workspaceRoot) return;
    try {
      const current = await host.git.getPrePushHookStatus(project.workspaceRoot);
      if (current.hookPath && !current.installed) {
        const nextStatus = await host.git.installPrePushHook(project.workspaceRoot);
        host.log.info("Auto-installed Ambly Git pre-push hook.", {
          projectId,
          hookPath: nextStatus.hookPath,
        });
        host.events.emit("hook-updated", { projectId, hookStatus: nextStatus }, { projectId });
      }
    } catch (error) {
      host.log.warn("Could not auto-install Git pre-push hook.", {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // Rehydrate thread index and project badges from persisted storage on activation.
  void (async () => {
    try {
      const projects = await host.orchestration.listProjects();
      for (const project of projects) {
        const runs = await loadStoredRuns(project.projectId);
        for (const run of runs) {
          if (run.reviewThreadId) {
            reviewThreadIndex.set(run.reviewThreadId, {
              projectId: project.projectId,
              runId: run.id,
            });
          }
        }
        syncProjectBadge(project.projectId, runs);
        await maybeAutoInstallHookForProject(project.projectId);
      }
    } catch (error) {
      host.log.debug("Deferred Push Gate startup hydration skipped.", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  })();

  host.onSettingsChange((_nextSettings, projectId) => {
    if (projectId) {
      void maybeAutoInstallHookForProject(projectId);
      return;
    }
    void host.orchestration
      .listProjects()
      .then((projects) =>
        Promise.all(projects.map((p) => maybeAutoInstallHookForProject(p.projectId))),
      )
      .catch(() => {});
  });

  // Live-track Ambly reviewer agent threads and stream updates to the side panel.
  host.orchestration.subscribe(
    { eventTypes: ["run.created", "run.updated", "message.updated"] },
    async (event) => {
      if (!event || typeof event !== "object") return;
      const threadId = event.threadId;
      if (typeof threadId !== "string") return;
      const tracked = reviewThreadIndex.get(threadId);
      if (!tracked) return;

      const runs = await loadMergedRuns(tracked.projectId);
      const target = runs.find((entry) => entry.id === tracked.runId);
      if (!target) return;

      let changed = false;
      const prevAgent = target.reviewerAgent ?? { status: "running", threadId };
      let nextAgent = { ...prevAgent, threadId };

      if (event.type === "run.created" || event.type === "run.updated") {
        const runStatus = event.payload?.status;
        if (
          runStatus === "preparing" ||
          runStatus === "queued" ||
          runStatus === "starting" ||
          runStatus === "running" ||
          runStatus === "waiting"
        ) {
          if (nextAgent.status !== "running") {
            nextAgent = {
              ...nextAgent,
              status: "running",
              summary: "Reviewer agent analyzing diff...",
              updatedAt: nowIso(),
            };
            changed = true;
          }
        } else if (runStatus === "completed") {
          nextAgent = {
            ...nextAgent,
            status: "completed",
            summary: nextAgent.excerpt
              ? nextAgent.excerpt.slice(0, 140)
              : "Reviewer agent completed review.",
            updatedAt: nowIso(),
          };
          host.ui.setBadge({
            id: `reviewer:${threadId}`,
            targetKind: "thread",
            targetId: threadId,
            label: "Reviewed",
            tone: "success",
            icon: "shield-check",
          });
          changed = true;
        } else if (
          runStatus === "failed" ||
          runStatus === "interrupted" ||
          runStatus === "cancelled"
        ) {
          nextAgent = {
            ...nextAgent,
            status: "failed",
            summary: `Reviewer agent ${runStatus}.`,
            updatedAt: nowIso(),
          };
          host.ui.setBadge({
            id: `reviewer:${threadId}`,
            targetKind: "thread",
            targetId: threadId,
            label: "Review halted",
            tone: "warning",
            icon: "shield-alert",
          });
          changed = true;
        }
      } else if (event.type === "message.updated") {
        const payload = event.payload;
        if (payload?.role === "assistant" && typeof payload.text === "string") {
          const trimmed = payload.text.trim();
          if (trimmed.length > 0 && (!payload.streaming || trimmed.length > 60)) {
            const excerpt = trimmed.slice(0, 360);
            if (excerpt !== nextAgent.excerpt) {
              nextAgent = {
                ...nextAgent,
                excerpt,
                summary: trimmed.split(/\r?\n/)[0]?.slice(0, 140) || nextAgent.summary,
                updatedAt: nowIso(),
              };
              changed = true;
            }
          }
        }
      }

      if (!changed) return;
      const updatedRun = { ...target, reviewerAgent: nextAgent };
      const updatedRuns = await saveRun(tracked.projectId, updatedRun);
      emitReviewUpdate(tracked.projectId, updatedRun, updatedRuns);
    },
  );

  // Register Push Gate handler for UI pushes, MCP pushes, and Git pre-push hook pushes.
  host.git.registerPushGate("push-gate", async (ctx) => {
    const { pushGateResult } = await executeReview({
      projectId: ctx.projectId,
      cwd: ctx.cwd,
      branch: ctx.branch,
      remote: ctx.remote,
      refs: ctx.refs,
      initiator: ctx.initiator,
      threadId: ctx.threadId,
      emitProgress: ctx.emitProgress,
    });
    return pushGateResult;
  });

  // Dynamic scoped MCP tools available to coding agents in projects where Push Gate is active.
  host.mcp.registerTool({
    name: "push_gate_check",
    description:
      "Run a Push Gate security and quality review against the current Git diff before pushing or opening a PR.",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["rules-only", "agent-and-rules"],
          description: "Optional override for the review engine on this run.",
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const modeOverride = args && typeof args.mode === "string" ? args.mode : undefined;
      const { run } = await executeReview({
        projectId: ctx.projectId,
        cwd: ctx.cwd,
        branch: null,
        remote: null,
        refs: [],
        initiator: "mcp",
        threadId: ctx.threadId,
        modeOverride,
      });
      return {
        status: run.status,
        decision: run.decision,
        branch: run.branch,
        headSha: run.headSha,
        shortSha: run.shortSha,
        summary: run.summary,
        diffSource: run.diffSource,
        diffStats: run.diffStats,
        findings: run.findings,
        reviewId: run.id,
        reviewThreadId: run.reviewThreadId ?? null,
      };
    },
  });

  host.mcp.registerTool({
    name: "push_gate_status",
    description:
      "Inspect recent Push Gate reviews, Git pre-push hook status, and active gate policy for the current project.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum number of recent runs to return (default 5).",
        },
      },
      additionalProperties: false,
    },
    handler: async (args, ctx) => {
      const limit =
        typeof args?.limit === "number" && Number.isFinite(args.limit)
          ? Math.max(1, Math.min(20, Math.floor(args.limit)))
          : 5;
      const [runs, hookStatus] = await Promise.all([
        loadMergedRuns(ctx.projectId),
        host.git.getPrePushHookStatus(ctx.cwd),
      ]);
      const settings = normalizeSettings(host.getSettings(ctx.projectId));
      return {
        projectId: ctx.projectId,
        policy: settings.gateMode,
        reviewEngine: settings.reviewEngine,
        hookStatus,
        activeReviewCount: runs.filter(
          (r) => r.status === "running" || r.reviewerAgent?.status === "running",
        ).length,
        blockedCount: runs.filter((r) => r.status === "blocked").length,
        latestRun: runs[0] ?? null,
        recentRuns: runs.slice(0, limit),
      };
    },
  });

  // Scoped agent instructions injected only for threads in active projects.
  host.agent.registerInstructions((ctx) => {
    const settings = normalizeSettings(host.getSettings(ctx.projectId));
    const lines = [
      `Push Gate is active for this project (policy: ${settings.gateMode}, engine: ${settings.reviewEngine}).`,
      "Run the `push_gate_check` MCP tool before pushing commits or opening a pull request so secrets, blocked patterns, and review findings are caught early.",
    ];
    if (settings.customRulesPrompt) {
      lines.push(`Additional Push Gate rules: ${settings.customRulesPrompt}`);
    }
    return lines.join(" ");
  });

  // Custom RPCs consumed by the Push Gate web/desktop client UI.
  host.rpc.handle("getState", async (payload, ctx) => {
    const projectId =
      (payload && typeof payload === "object" && typeof payload.projectId === "string"
        ? payload.projectId
        : undefined) ??
      ctx.projectId ??
      null;
    const settings = normalizeSettings(host.getSettings(projectId));
    const runs = await loadMergedRuns(projectId);
    const project = projectId ? await host.orchestration.getProject(projectId) : null;
    const cwd = await resolveWorkspaceCwd(projectId, ctx.threadId, undefined);
    const hookStatus = cwd
      ? await host.git.getPrePushHookStatus(cwd)
      : { installed: false, hookPath: null, hasPreviousHook: false };

    return {
      projectId,
      projectTitle: project?.title ?? null,
      runs,
      hookStatus,
      settings,
      activeReviewCount: runs.filter(
        (r) => r.status === "running" || r.reviewerAgent?.status === "running",
      ).length,
      blockedCount: runs.filter((r) => r.status === "blocked").length,
      latestRun: runs[0] ?? null,
    };
  });

  host.rpc.handle("runReview", async (payload, ctx) => {
    const body = payload && typeof payload === "object" ? payload : {};
    const projectId =
      (typeof body.projectId === "string" ? body.projectId : undefined) ?? ctx.projectId ?? null;
    const cwd = await resolveWorkspaceCwd(
      projectId,
      ctx.threadId,
      typeof body.cwd === "string" ? body.cwd : undefined,
    );
    if (!cwd) {
      throw new Error("Select a project with a workspace folder before running Push Gate.");
    }
    const modeOverride = typeof body.mode === "string" ? body.mode : undefined;
    const { run, runs } = await executeReview({
      projectId,
      cwd,
      branch: null,
      remote: null,
      refs: [],
      initiator: "manual",
      threadId: ctx.threadId,
      modeOverride,
    });
    return { run, runs };
  });

  host.rpc.handle("approveOverride", async (payload, ctx) => {
    const body = payload && typeof payload === "object" ? payload : {};
    const projectId =
      (typeof body.projectId === "string" ? body.projectId : undefined) ?? ctx.projectId ?? null;
    const runs = await loadMergedRuns(projectId);
    const target =
      (typeof body.runId === "string" ? runs.find((entry) => entry.id === body.runId) : null) ??
      runs.find((entry) => entry.status === "blocked") ??
      runs[0];
    if (!target) {
      throw new Error("No review run found to override.");
    }

    const headSha =
      (typeof body.headSha === "string" && body.headSha.trim().length > 0
        ? body.headSha.trim()
        : target.headSha) ?? "workspace";
    const overrideEntry = {
      runId: target.id,
      headSha,
      approvedAt: nowIso(),
      reason:
        typeof body.reason === "string" && body.reason.trim().length > 0
          ? body.reason.trim()
          : "Approved by user in Push Gate",
    };
    await saveOverride(projectId, headSha, overrideEntry);

    const updatedRun = {
      ...target,
      status: "overridden",
      decision: "allow",
      override: overrideEntry,
      summary: `Push approved via override (${target.shortSha ?? "HEAD"}).`,
    };
    const nextRuns = await saveRun(projectId, updatedRun);
    emitReviewUpdate(projectId, updatedRun, nextRuns);
    return { ok: true, run: updatedRun, runs: nextRuns };
  });

  host.rpc.handle("toggleGitHook", async (payload, ctx) => {
    const body = payload && typeof payload === "object" ? payload : {};
    const projectId =
      (typeof body.projectId === "string" ? body.projectId : undefined) ?? ctx.projectId ?? null;
    const cwd = await resolveWorkspaceCwd(projectId, ctx.threadId, undefined);
    if (!cwd) {
      throw new Error("Select a project with a Git repository to manage the pre-push hook.");
    }
    const current = await host.git.getPrePushHookStatus(cwd);
    const shouldInstall = typeof body.install === "boolean" ? body.install : !current.installed;
    const hookStatus = shouldInstall
      ? await host.git.installPrePushHook(cwd)
      : await host.git.uninstallPrePushHook(cwd);

    host.events.emit(
      "hook-updated",
      { projectId, hookStatus },
      projectId ? { projectId } : undefined,
    );
    return { hookStatus };
  });

  host.rpc.handle("clearHistory", async (payload, ctx) => {
    const body = payload && typeof payload === "object" ? payload : {};
    const projectId =
      (typeof body.projectId === "string" ? body.projectId : undefined) ?? ctx.projectId ?? null;
    const key = scopeKeyFor(projectId);
    const existing = await loadMergedRuns(projectId);
    const runningOnly = existing.filter((entry) => entry.status === "running");
    const keptRunIds = new Set(runningOnly.map((entry) => entry.id));
    for (const [threadId, entry] of Array.from(reviewThreadIndex.entries())) {
      if (entry.projectId === projectId && !keptRunIds.has(entry.runId)) {
        reviewThreadIndex.delete(threadId);
        host.ui.removeBadge(`reviewer:${threadId}`);
      }
    }
    await host.storage.set(STORAGE_RUNS_KEY, runningOnly, key);
    await host.storage.delete(STORAGE_OVERRIDES_KEY, key);
    syncProjectBadge(projectId, runningOnly);
    host.events.emit(
      "review-updated",
      {
        projectId,
        run: runningOnly[0] ?? null,
        activeReviewCount: runningOnly.length,
        blockedCount: 0,
      },
      projectId ? { projectId } : undefined,
    );
    return { ok: true, runs: runningOnly };
  });

  // Declarative action available across Web, Desktop, and Mobile clients.
  host.ui.registerAction(
    {
      id: "run-review",
      label: "Run Push Gate review",
      description: "Scan the current Git diff for secrets, blocked patterns, and review findings.",
      icon: "shield-check",
      target: "project",
    },
    async (ctx) => {
      const cwd = await resolveWorkspaceCwd(ctx.projectId ?? null, ctx.threadId, undefined);
      if (!cwd) {
        throw new Error("No workspace directory available for this project.");
      }
      const { run } = await executeReview({
        projectId: ctx.projectId ?? null,
        cwd,
        branch: null,
        remote: null,
        refs: [],
        initiator: "manual",
        threadId: ctx.threadId,
      });
      return {
        status: run.status,
        summary: run.summary,
        findingsCount: run.findings.length,
        reviewId: run.id,
        reviewThreadId: run.reviewThreadId ?? null,
      };
    },
  );

  host.log.info("Push Gate server plugin activated.");
}
