const EMPTY_STATE = Object.freeze({
  loading: false,
  running: false,
  hookBusy: false,
  error: null,
  projectId: null,
  projectTitle: null,
  runs: [],
  hookStatus: { installed: false, hookPath: null, hasPreviousHook: false },
  settings: {
    gateMode: "block-critical",
    reviewEngine: "agent-and-rules",
    autoInstallGitHook: false,
    customRulesPrompt: "",
    blockedPatterns: "PRIVATE KEY,AKIA,DO_NOT_PUSH",
    previewViewportPreset: "default",
  },
  activeReviewCount: 0,
  blockedCount: 0,
  latestRun: null,
});

function formatRelativeTime(isoString) {
  if (!isoString) return "";
  const timestamp = Date.parse(isoString);
  if (!Number.isFinite(timestamp)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 10) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return `${Math.floor(diffHours / 24)}d ago`;
}

function gateModeLabel(mode) {
  if (mode === "block-any") return "Block any";
  if (mode === "advisory") return "Advisory";
  return "Block critical";
}

function reviewEngineLabel(engine) {
  return engine === "rules-only" ? "Rules only" : "Rules + Agent";
}

function initiatorLabel(initiator) {
  if (initiator === "git-hook") return "Git Hook";
  if (initiator === "ui") return "Push";
  if (initiator === "mcp") return "MCP Tool";
  return "Manual";
}

function runStatusMeta(status) {
  switch (status) {
    case "running":
      return {
        label: "Reviewing",
        badgeVariant: "info",
        dotClass: "pg-dot-info",
        pillClass: "pg-header-pill-info",
      };
    case "blocked":
      return {
        label: "Blocked",
        badgeVariant: "error",
        dotClass: "pg-dot-danger",
        pillClass: "pg-header-pill-danger",
      };
    case "warned":
      return {
        label: "Warned",
        badgeVariant: "warning",
        dotClass: "pg-dot-warning",
        pillClass: "pg-header-pill-warning",
      };
    case "overridden":
      return {
        label: "Overridden",
        badgeVariant: "success",
        dotClass: "pg-dot-success",
        pillClass: "pg-header-pill-success",
      };
    case "approved":
      return {
        label: "Approved",
        badgeVariant: "success",
        dotClass: "pg-dot-success",
        pillClass: "pg-header-pill-success",
      };
    default:
      return { label: "Idle", badgeVariant: "secondary", dotClass: "", pillClass: "" };
  }
}

function severityBadgeVariant(severity) {
  if (severity === "critical") return "error";
  if (severity === "warning") return "warning";
  return "info";
}

function extractToolPayload(item) {
  if (!item || typeof item !== "object") return null;
  const raw = item.output ?? item.result ?? null;
  if (raw == null) return null;

  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (typeof raw === "object") {
    if (Array.isArray(raw.content)) {
      const textBlock = raw.content.find(
        (entry) => entry && typeof entry === "object" && typeof entry.text === "string",
      );
      if (textBlock) {
        try {
          return JSON.parse(textBlock.text);
        } catch {
          return null;
        }
      }
    }
    return raw;
  }
  return null;
}

export function activate(host) {
  const { React, h, Fragment, ui, icons, toast } = host;
  const { useState, useEffect, useMemo, useSyncExternalStore } = React;
  const { Button, Badge, Switch, Spinner, Separator, ScrollArea } = ui;

  // Shared per-project reactive cache across all Push Gate UI slots.
  const stateByKey = new Map();
  const inFlightRefresh = new Map();
  const reviewerThreadIds = new Set();
  const listeners = new Set();

  function keyFor(projectId) {
    return projectId ?? "__global__";
  }

  function emitChange() {
    for (const listener of Array.from(listeners)) {
      try {
        listener();
      } catch (error) {
        console.error("[push-gate] subscriber error", error);
      }
    }
  }

  function getSnapshot(projectId) {
    return stateByKey.get(keyFor(projectId)) ?? EMPTY_STATE;
  }

  function setProjectState(projectId, updater) {
    const key = keyFor(projectId);
    const prev = stateByKey.get(key) ?? EMPTY_STATE;
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (Array.isArray(next.runs)) {
      for (const run of next.runs) {
        if (run && typeof run.reviewThreadId === "string" && run.reviewThreadId.length > 0) {
          reviewerThreadIds.add(run.reviewThreadId);
        }
      }
    }
    stateByKey.set(key, next);
    emitChange();
    return next;
  }

  function subscribeStore(listener) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function resolveActiveProjectId(explicitProjectId) {
    if (explicitProjectId) return explicitProjectId;
    return host.context.get().projectId ?? null;
  }

  async function refreshState(projectId, options = {}) {
    const targetProjectId = resolveActiveProjectId(projectId);
    if (targetProjectId && !host.app.isActiveForProject(targetProjectId)) {
      return getSnapshot(targetProjectId);
    }
    const key = keyFor(targetProjectId);
    if (!options.force && inFlightRefresh.has(key)) {
      return inFlightRefresh.get(key);
    }

    setProjectState(targetProjectId, (prev) => ({
      ...prev,
      loading: prev.runs.length === 0,
      error: null,
    }));

    const request = host.server
      .call(
        "getState",
        targetProjectId ? { projectId: targetProjectId } : {},
        targetProjectId ? { projectId: targetProjectId } : undefined,
      )
      .then((data) => {
        const runs = Array.isArray(data?.runs) ? data.runs : [];
        return setProjectState(targetProjectId, (prev) => ({
          ...prev,
          loading: false,
          error: null,
          projectId: data?.projectId ?? targetProjectId,
          projectTitle: data?.projectTitle ?? prev.projectTitle,
          runs,
          hookStatus: data?.hookStatus ?? prev.hookStatus,
          settings: data?.settings ?? prev.settings,
          activeReviewCount: data?.activeReviewCount ?? 0,
          blockedCount: data?.blockedCount ?? 0,
          latestRun: data?.latestRun ?? runs[0] ?? null,
        }));
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        return setProjectState(targetProjectId, (prev) => ({
          ...prev,
          loading: false,
          error: message,
        }));
      })
      .finally(() => {
        inFlightRefresh.delete(key);
      });

    inFlightRefresh.set(key, request);
    return request;
  }

  async function triggerReview(projectId, options = {}) {
    const targetProjectId = resolveActiveProjectId(projectId);
    setProjectState(targetProjectId, (prev) => ({ ...prev, running: true, error: null }));
    try {
      const payload = {
        ...(targetProjectId ? { projectId: targetProjectId } : {}),
        ...(options.mode ? { mode: options.mode } : {}),
      };
      const result = await host.server.call(
        "runReview",
        payload,
        targetProjectId ? { projectId: targetProjectId } : undefined,
      );
      const runs = Array.isArray(result?.runs) ? result.runs : getSnapshot(targetProjectId).runs;
      const latestRun = result?.run ?? runs[0] ?? null;
      setProjectState(targetProjectId, (prev) => ({
        ...prev,
        running: false,
        runs,
        latestRun,
        activeReviewCount: runs.filter(
          (r) => r.status === "running" || r.reviewerAgent?.status === "running",
        ).length,
        blockedCount: runs.filter((r) => r.status === "blocked").length,
      }));
      if (latestRun?.status === "blocked") {
        toast.error("Push Gate blocked", latestRun.summary);
      } else if (latestRun?.status === "warned") {
        toast.warning("Push Gate warnings", latestRun.summary);
      } else if (latestRun) {
        toast.success("Push Gate clear", latestRun.summary);
      }
      return latestRun;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setProjectState(targetProjectId, (prev) => ({ ...prev, running: false, error: message }));
      toast.error("Push Gate failed", message);
      return null;
    }
  }

  async function approveOverride(projectId, run) {
    const targetProjectId = resolveActiveProjectId(projectId);
    try {
      const result = await host.server.call(
        "approveOverride",
        {
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
          ...(run?.id ? { runId: run.id } : {}),
          ...(run?.headSha ? { headSha: run.headSha } : {}),
        },
        targetProjectId ? { projectId: targetProjectId } : undefined,
      );
      const runs = Array.isArray(result?.runs) ? result.runs : getSnapshot(targetProjectId).runs;
      setProjectState(targetProjectId, (prev) => ({
        ...prev,
        runs,
        latestRun: runs[0] ?? null,
        blockedCount: runs.filter((r) => r.status === "blocked").length,
      }));
      toast.success("Override approved", "Next push for this commit will proceed.");
    } catch (error) {
      toast.error(
        "Could not approve override",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async function toggleGitHook(projectId, install) {
    const targetProjectId = resolveActiveProjectId(projectId);
    setProjectState(targetProjectId, (prev) => ({ ...prev, hookBusy: true }));
    try {
      const result = await host.server.call(
        "toggleGitHook",
        {
          ...(targetProjectId ? { projectId: targetProjectId } : {}),
          ...(typeof install === "boolean" ? { install } : {}),
        },
        targetProjectId ? { projectId: targetProjectId } : undefined,
      );
      const hookStatus = result?.hookStatus ?? {
        installed: Boolean(install),
        hookPath: null,
        hasPreviousHook: false,
      };
      setProjectState(targetProjectId, (prev) => ({
        ...prev,
        hookBusy: false,
        hookStatus,
      }));
      toast.info(
        hookStatus.installed ? "Git pre-push hook installed" : "Git pre-push hook removed",
        hookStatus.hookPath ?? undefined,
      );
    } catch (error) {
      setProjectState(targetProjectId, (prev) => ({ ...prev, hookBusy: false }));
      toast.error("Git hook update failed", error instanceof Error ? error.message : String(error));
    }
  }

  async function clearHistory(projectId) {
    const targetProjectId = resolveActiveProjectId(projectId);
    try {
      const result = await host.server.call(
        "clearHistory",
        targetProjectId ? { projectId: targetProjectId } : {},
        targetProjectId ? { projectId: targetProjectId } : undefined,
      );
      const runs = Array.isArray(result?.runs) ? result.runs : [];
      setProjectState(targetProjectId, (prev) => ({
        ...prev,
        runs,
        latestRun: runs[0] ?? null,
        activeReviewCount: runs.length,
        blockedCount: 0,
      }));
      toast.info("Push Gate history cleared");
    } catch (error) {
      toast.error(
        "Could not clear history",
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  function useProjectGateState(projectId) {
    const targetProjectId = resolveActiveProjectId(projectId);
    const snapshot = useSyncExternalStore(
      subscribeStore,
      () => getSnapshot(targetProjectId),
      () => EMPTY_STATE,
    );

    useEffect(() => {
      const key = keyFor(targetProjectId);
      if (
        !stateByKey.has(key) &&
        (!targetProjectId || host.app.isActiveForProject(targetProjectId))
      ) {
        void refreshState(targetProjectId);
      }
    }, [targetProjectId]);

    return {
      projectId: targetProjectId,
      state: snapshot,
    };
  }

  function isReviewerThread(threadId, projectId) {
    if (!threadId) return false;
    if (reviewerThreadIds.has(threadId)) return true;
    const threads = host.app.getThreads(projectId);
    const match = threads.find((t) => t.id === threadId);
    return Boolean(
      match && typeof match.title === "string" && match.title.startsWith("Push Gate Review:"),
    );
  }

  // Subscribe to live server events so every slot updates in real time.
  host.server.onEvent("review-updated", (event) => {
    const payload = event.payload && typeof event.payload === "object" ? event.payload : null;
    const projectId = event.projectId ?? payload?.projectId ?? null;
    const incomingRun = payload?.run ?? null;
    if (!incomingRun) {
      void refreshState(projectId, { force: true });
      return;
    }
    setProjectState(projectId, (prev) => {
      const filtered = prev.runs.filter((entry) => entry.id !== incomingRun.id);
      const nextRuns = [incomingRun, ...filtered].sort((a, b) =>
        String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")),
      );
      return {
        ...prev,
        loading: false,
        running: incomingRun.status === "running",
        runs: nextRuns,
        latestRun: nextRuns[0] ?? null,
        activeReviewCount:
          typeof payload?.activeReviewCount === "number"
            ? payload.activeReviewCount
            : nextRuns.filter(
                (r) => r.status === "running" || r.reviewerAgent?.status === "running",
              ).length,
        blockedCount:
          typeof payload?.blockedCount === "number"
            ? payload.blockedCount
            : nextRuns.filter((r) => r.status === "blocked").length,
      };
    });
  });

  host.server.onEvent("hook-updated", (event) => {
    const payload = event.payload && typeof event.payload === "object" ? event.payload : null;
    const projectId = event.projectId ?? payload?.projectId ?? null;
    if (!payload?.hookStatus) return;
    setProjectState(projectId, (prev) => ({
      ...prev,
      hookStatus: payload.hookStatus,
    }));
  });

  host.context.subscribe((snapshot) => {
    if (snapshot.projectId && host.app.isActiveForProject(snapshot.projectId)) {
      if (!stateByKey.has(keyFor(snapshot.projectId))) {
        void refreshState(snapshot.projectId);
      }
    }
    emitChange();
  });

  const initialCtx = host.context.get();
  if (initialCtx.projectId && host.app.isActiveForProject(initialCtx.projectId)) {
    void refreshState(initialCtx.projectId);
  }

  function Icon({ name, size = 14, className }) {
    const Comp = icons.get(name);
    return h(Comp, { size, className, "aria-hidden": true });
  }

  function FindingsList({ findings, severityFilter = "all" }) {
    const filtered =
      severityFilter === "all" ? findings : findings.filter((f) => f.severity === severityFilter);
    if (!filtered || filtered.length === 0) return null;

    return h(
      "div",
      { className: "pg-findings" },
      filtered.map((finding, idx) =>
        h(
          "div",
          {
            key: `${finding.file ?? "ws"}:${finding.line ?? 0}:${idx}`,
            className: `pg-finding pg-finding-${finding.severity || "info"}`,
          },
          h(
            "div",
            { className: "pg-finding-head" },
            h(
              Badge,
              { size: "sm", variant: severityBadgeVariant(finding.severity) },
              finding.severity,
            ),
            finding.file
              ? h(
                  "span",
                  { className: "pg-finding-file" },
                  `${finding.file}${finding.line ? `:${finding.line}` : ""}`,
                )
              : null,
          ),
          h("p", { className: "pg-finding-msg" }, finding.message),
          finding.suggestion
            ? h("p", { className: "pg-finding-suggestion" }, finding.suggestion)
            : null,
        ),
      ),
    );
  }

  function RunCard({ run, projectId, severityFilter = "all" }) {
    const meta = runStatusMeta(run.status);
    const cardTone =
      run.status === "blocked"
        ? "pg-card pg-card-blocked"
        : run.status === "warned"
          ? "pg-card pg-card-warned"
          : run.status === "running"
            ? "pg-card pg-card-running"
            : "pg-card";

    const agent = run.reviewerAgent;
    const stats = run.diffStats ?? { filesChanged: 0, additions: 0, deletions: 0 };

    return h(
      "article",
      { className: cardTone },
      h(
        "div",
        { className: "pg-card-row" },
        h(
          "div",
          { className: "pg-actions-row" },
          h(
            Badge,
            { size: "sm", variant: meta.badgeVariant },
            run.status === "running" ? h(Spinner, { className: "size-3" }) : null,
            meta.label,
          ),
          h(Badge, { size: "sm", variant: "outline" }, initiatorLabel(run.initiator)),
          run.branch
            ? h(
                "span",
                { className: "pg-meta-row pg-mono" },
                h(Icon, { name: "git-branch", size: 12 }),
                run.branch,
              )
            : null,
          run.shortSha ? h("span", { className: "pg-mono pg-muted-text" }, run.shortSha) : null,
        ),
        h("span", { className: "pg-muted-text" }, formatRelativeTime(run.startedAt)),
      ),
      h("p", { className: "pg-summary-text" }, run.summary),
      h(
        "div",
        { className: "pg-meta-row" },
        h("span", null, `${stats.filesChanged} file${stats.filesChanged === 1 ? "" : "s"}`),
        h("span", { className: "pg-diff-add pg-mono" }, `+${stats.additions}`),
        h("span", { className: "pg-diff-del pg-mono" }, `-${stats.deletions}`),
        h("span", null, `policy: ${gateModeLabel(run.gateMode)}`),
        run.diffSource && run.diffSource !== "pending"
          ? h("span", null, `diff: ${run.diffSource}`)
          : null,
      ),
      agent
        ? h(
            "div",
            { className: "pg-agent-box" },
            h(
              "div",
              { className: "pg-card-row" },
              h(
                "div",
                { className: "pg-actions-row" },
                h(Icon, { name: "bot", size: 13 }),
                h(
                  "span",
                  { className: "pg-summary-text", style: { fontWeight: 500 } },
                  "Reviewer Agent",
                ),
                h(
                  Badge,
                  {
                    size: "sm",
                    variant:
                      agent.status === "running"
                        ? "info"
                        : agent.status === "completed"
                          ? "success"
                          : agent.status === "failed"
                            ? "warning"
                            : "secondary",
                  },
                  agent.status === "running" ? h(Spinner, { className: "size-3" }) : null,
                  agent.status,
                ),
              ),
              run.reviewThreadId
                ? h(
                    Button,
                    {
                      size: "xs",
                      variant: "outline",
                      onClick: () => host.navigation.openThread(run.reviewThreadId),
                    },
                    h(Icon, { name: "external-link", size: 12 }),
                    "Open Agent Thread",
                  )
                : null,
            ),
            agent.excerpt
              ? h("p", { className: "pg-agent-excerpt" }, agent.excerpt)
              : agent.summary || agent.reason
                ? h("p", { className: "pg-muted-text" }, agent.summary || agent.reason)
                : null,
          )
        : null,
      h(FindingsList, { findings: run.findings ?? [], severityFilter }),
      run.status === "blocked"
        ? h(
            "div",
            { className: "pg-actions-row" },
            h(
              Button,
              {
                size: "xs",
                variant: "warning-outline",
                onClick: () => void approveOverride(projectId, run),
              },
              h(Icon, { name: "unlock", size: 12 }),
              "Approve Override",
            ),
          )
        : null,
    );
  }

  // 1. Right Panel Side View
  function PushGateSidePanel(props) {
    const { projectId, state } = useProjectGateState(props.projectId);
    const latest = state.latestRun;
    const isActive = state.running || state.activeReviewCount > 0;
    const topMeta = runStatusMeta(isActive ? "running" : latest?.status);

    return h(
      "div",
      { className: "pg-panel" },
      h(
        "header",
        { className: "pg-panel-header" },
        h(
          "div",
          { className: "pg-header-title" },
          h(Icon, { name: "shield-check", size: 16 }),
          h(
            "div",
            null,
            h("h2", { className: "pg-header-heading" }, "Push Gate"),
            h(
              "p",
              { className: "pg-header-subtitle" },
              state.projectTitle
                ? `${state.projectTitle} · ${gateModeLabel(state.settings.gateMode)}`
                : gateModeLabel(state.settings.gateMode),
            ),
          ),
          h(Badge, { size: "sm", variant: topMeta.badgeVariant }, topMeta.label),
        ),
        h(
          "div",
          { className: "pg-actions-row" },
          h(
            Button,
            {
              size: "xs",
              variant: "default",
              disabled: state.running || !projectId,
              onClick: () => void triggerReview(projectId),
            },
            state.running
              ? h(Spinner, { className: "size-3" })
              : h(Icon, { name: "play", size: 12 }),
            "Run Review",
          ),
          h(
            Button,
            {
              size: "icon-xs",
              variant: "outline",
              title: "Refresh Push Gate state",
              onClick: () => void refreshState(projectId, { force: true }),
            },
            h(Icon, { name: "refresh-cw", size: 12 }),
          ),
          h(
            Button,
            {
              size: "icon-xs",
              variant: "ghost",
              title: "Open Push Gate Dashboard",
              onClick: () => host.navigation.openView("dashboard"),
            },
            h(Icon, { name: "gauge", size: 12 }),
          ),
        ),
      ),
      h(
        ScrollArea,
        { className: "flex-1 min-h-0" },
        h(
          "div",
          { className: "pg-body" },
          h(
            "div",
            { className: "pg-hook-row" },
            h(
              "div",
              { style: { minWidth: 0 } },
              h(
                "div",
                { className: "pg-actions-row" },
                h(Icon, { name: state.hookStatus.installed ? "lock" : "unlock", size: 13 }),
                h(
                  "span",
                  { className: "pg-summary-text", style: { fontWeight: 500 } },
                  "Git pre-push hook",
                ),
                h(
                  Badge,
                  { size: "sm", variant: state.hookStatus.installed ? "success" : "secondary" },
                  state.hookStatus.installed ? "Installed" : "Not installed",
                ),
              ),
              h(
                "p",
                { className: "pg-muted-text" },
                state.hookStatus.installed
                  ? "Terminal git push commands are checked by Push Gate."
                  : "Enable to intercept terminal git push in addition to Ambly pushes.",
              ),
            ),
            h(Switch, {
              size: "sm",
              checked: Boolean(state.hookStatus.installed),
              disabled: state.hookBusy || !projectId,
              onCheckedChange: (checked) => void toggleGitHook(projectId, Boolean(checked)),
            }),
          ),
          state.error
            ? h(
                "div",
                { className: "pg-card pg-card-blocked" },
                h("p", { className: "pg-summary-text" }, state.error),
              )
            : null,
          state.loading
            ? h(
                "div",
                { className: "pg-empty" },
                h(Spinner, { className: "size-4" }),
                h("span", { className: "pg-muted-text" }, "Loading Push Gate reviews..."),
              )
            : state.runs.length === 0
              ? h(
                  "div",
                  { className: "pg-empty" },
                  h(Icon, { name: "shield-check", size: 22 }),
                  h("p", { className: "pg-summary-text" }, "No Push Gate reviews yet"),
                  h(
                    "p",
                    { className: "pg-muted-text" },
                    "Run a review now, call /push-gate in chat, or push from Ambly to see live checks and reviewer agent activity.",
                  ),
                )
              : h(
                  Fragment,
                  null,
                  state.runs.map((run) => h(RunCard, { key: run.id, run, projectId })),
                  h(Separator),
                  h(
                    "div",
                    { className: "pg-card-row" },
                    h(
                      "span",
                      { className: "pg-muted-text" },
                      `Engine: ${reviewEngineLabel(state.settings.reviewEngine)}`,
                    ),
                    h(
                      Button,
                      {
                        size: "xs",
                        variant: "ghost-muted",
                        onClick: () => void clearHistory(projectId),
                      },
                      h(Icon, { name: "trash", size: 12 }),
                      "Clear history",
                    ),
                  ),
                ),
        ),
      ),
    );
  }

  host.rightPanel.registerSurface({
    id: "push-gate-reviews-surface",
    surfaceId: "reviews",
    title: "Push Gate",
    icon: "shield-check",
    description: "Pre-push checks and live reviewer agent activity",
    showInTabMenu: true,
    render: PushGateSidePanel,
  });

  // 2. Sidebar Customization: Scoped Section, Nav Item, and Reviewer Thread Badge
  function SidebarGateSection(props) {
    const { projectId, state } = useProjectGateState(props.projectId);
    const latest = state.latestRun;
    const isActive = state.running || state.activeReviewCount > 0;
    const meta = runStatusMeta(isActive ? "running" : latest?.status);

    return h(
      "div",
      { className: "pg-sidebar-card" },
      h(
        "div",
        { className: "pg-card-row" },
        h(
          "div",
          { className: "pg-sidebar-title" },
          h("span", { className: `pg-status-dot ${meta.dotClass}` }),
          h("span", null, "Push Gate"),
        ),
        h(Badge, { size: "sm", variant: meta.badgeVariant }, meta.label),
      ),
      h(
        "div",
        { className: "pg-meta-row" },
        h("span", null, gateModeLabel(state.settings.gateMode)),
        state.blockedCount > 0 ? h("span", null, `· ${state.blockedCount} blocked`) : null,
        state.activeReviewCount > 0 ? h("span", null, `· ${state.activeReviewCount} active`) : null,
      ),
      h(
        "div",
        { className: "pg-sidebar-actions" },
        h(
          Button,
          {
            size: "xs",
            variant: "outline",
            className: "flex-1",
            onClick: () => host.rightPanel.openSurface("reviews"),
          },
          h(Icon, { name: "panel-right", size: 12 }),
          "Side View",
        ),
        h(
          Button,
          {
            size: "xs",
            variant: "secondary",
            disabled: state.running || !projectId,
            onClick: () => {
              host.rightPanel.openSurface("reviews");
              void triggerReview(projectId);
            },
          },
          state.running ? h(Spinner, { className: "size-3" }) : h(Icon, { name: "play", size: 12 }),
          "Run",
        ),
      ),
    );
  }

  host.sidebar.registerSection({
    id: "push-gate-sidebar-section",
    placement: "above-projects",
    order: 10,
    when: (ctx) => Boolean(ctx.projectId),
    render: SidebarGateSection,
  });

  host.sidebar.registerNavItem({
    id: "push-gate-dashboard-nav",
    label: "Push Gate",
    icon: "shield-check",
    viewPath: "dashboard",
    badge: (ctx) => {
      const snap = getSnapshot(ctx.projectId);
      if (snap.activeReviewCount > 0) return snap.activeReviewCount;
      if (snap.blockedCount > 0) return snap.blockedCount;
      return null;
    },
  });

  function ReviewerThreadBadge(props) {
    useSyncExternalStore(
      subscribeStore,
      () => reviewerThreadIds.size,
      () => 0,
    );
    if (!isReviewerThread(props.threadId, props.projectId)) return null;
    return h(
      Badge,
      { size: "sm", variant: "info" },
      h(Icon, { name: "shield-check", size: 11 }),
      "Reviewer",
    );
  }

  host.sidebar.registerThreadBadge({
    id: "push-gate-reviewer-badge",
    render: ReviewerThreadBadge,
  });

  // 3. Chat View Integration: Header Pill, Composer Banner, Custom Tool Card, Slash Command
  function ChatHeaderGatePill(props) {
    const { state } = useProjectGateState(props.projectId);
    const latest = state.latestRun;
    const isActive = state.running || state.activeReviewCount > 0;
    const status = isActive ? "running" : latest?.status;
    const meta = runStatusMeta(status);

    let text = "Push Gate: Clear";
    if (status === "running") {
      text = "Push Gate: Reviewing";
    } else if (status === "blocked") {
      const count = latest?.counts?.critical || latest?.findings?.length || state.blockedCount || 1;
      text = `Push Gate: Blocked (${count})`;
    } else if (status === "warned") {
      const count = latest?.findings?.length || 1;
      text = `Push Gate: Warn (${count})`;
    } else if (!latest) {
      text = "Push Gate: Ready";
    }

    return h(
      "button",
      {
        type: "button",
        className: `pg-header-pill ${meta.pillClass}`,
        onClick: () => host.rightPanel.openSurface("reviews"),
        title: "Open Push Gate review side panel (Mod+Shift+G)",
      },
      h("span", { className: `pg-status-dot ${meta.dotClass}` }),
      h("span", null, text),
    );
  }

  host.chat.registerHeaderWidget({
    id: "push-gate-header-pill",
    align: "right",
    render: ChatHeaderGatePill,
  });

  function ChatComposerGateBanner(props) {
    const { projectId, state } = useProjectGateState(props.projectId);
    const latest = state.latestRun;
    const isRunning = state.running || latest?.status === "running";
    const isBlocked = !isRunning && latest?.status === "blocked";
    if (!isRunning && !isBlocked) return null;

    return h(
      "div",
      {
        className: `pg-composer-banner ${isBlocked ? "pg-composer-banner-danger" : "pg-composer-banner-info"}`,
      },
      h(
        "div",
        { className: "pg-actions-row", style: { minWidth: 0, flex: "1 1 auto" } },
        isRunning ? h(Spinner, { className: "size-3.5" }) : h(Icon, { name: "shield-x", size: 15 }),
        h(
          "div",
          { style: { minWidth: 0 } },
          h(
            "p",
            { className: "pg-summary-text", style: { fontWeight: 600 } },
            isRunning ? "Push Gate review in progress" : "Push blocked by Push Gate",
          ),
          h("p", { className: "pg-muted-text" }, latest?.summary ?? "Scanning current Git diff..."),
        ),
      ),
      h(
        "div",
        { className: "pg-actions-row" },
        h(
          Button,
          {
            size: "xs",
            variant: "outline",
            onClick: () => host.rightPanel.openSurface("reviews"),
          },
          h(Icon, { name: "eye", size: 12 }),
          "Inspect in Side View",
        ),
        isBlocked
          ? h(
              Button,
              {
                size: "xs",
                variant: "warning-outline",
                onClick: () => void approveOverride(projectId, latest),
              },
              h(Icon, { name: "unlock", size: 12 }),
              "Approve Override",
            )
          : null,
      ),
    );
  }

  host.chat.registerBanner({
    id: "push-gate-composer-banner",
    placement: "composer",
    render: ChatComposerGateBanner,
  });

  function PushGateToolCard(props) {
    const [expanded, setExpanded] = useState(false);
    const data = useMemo(() => extractToolPayload(props.item), [props.item]);
    const isStatusTool =
      typeof props.toolName === "string" && props.toolName.includes("push_gate_status");

    if (!data) {
      if (props.fallback) return props.fallback;
      return h(
        "div",
        { className: "pg-tool-card" },
        h(
          "div",
          { className: "pg-actions-row" },
          h(Spinner, { className: "size-3.5" }),
          h("span", { className: "pg-summary-text" }, "Running Push Gate check..."),
        ),
      );
    }

    const activeRun = isStatusTool ? data.latestRun : data;
    const status = activeRun?.status ?? "approved";
    const meta = runStatusMeta(status);
    const findings = Array.isArray(activeRun?.findings) ? activeRun.findings : [];
    const stats = activeRun?.diffStats ?? null;
    const summary = isStatusTool
      ? `Policy: ${gateModeLabel(data.policy)} · Hook: ${data.hookStatus?.installed ? "installed" : "off"} · ${data.recentRuns?.length ?? 0} recent runs`
      : (activeRun?.summary ?? "Push Gate review completed.");

    return h(
      "div",
      { className: "pg-tool-card" },
      h(
        "button",
        {
          type: "button",
          className: "pg-tool-toggle",
          onClick: () => setExpanded((prev) => !prev),
        },
        h(
          "div",
          { className: "pg-actions-row", style: { minWidth: 0 } },
          h(Icon, { name: "shield-check", size: 14 }),
          h(
            "span",
            { className: "pg-summary-text", style: { fontWeight: 600 } },
            isStatusTool ? "Push Gate Status" : "Push Gate Verdict",
          ),
          h(Badge, { size: "sm", variant: meta.badgeVariant }, meta.label),
          findings.length > 0
            ? h(
                Badge,
                { size: "sm", variant: "outline" },
                `${findings.length} finding${findings.length === 1 ? "" : "s"}`,
              )
            : null,
        ),
        h("span", { className: "pg-muted-text" }, expanded ? "Hide details" : "Inspect"),
      ),
      h("p", { className: "pg-summary-text" }, summary),
      stats
        ? h(
            "div",
            { className: "pg-meta-row" },
            activeRun?.branch ? h("span", { className: "pg-mono" }, activeRun.branch) : null,
            h("span", null, `${stats.filesChanged} files`),
            h("span", { className: "pg-diff-add pg-mono" }, `+${stats.additions}`),
            h("span", { className: "pg-diff-del pg-mono" }, `-${stats.deletions}`),
          )
        : null,
      expanded
        ? h(
            Fragment,
            null,
            h(FindingsList, { findings }),
            h(
              "div",
              { className: "pg-actions-row" },
              h(
                Button,
                {
                  size: "xs",
                  variant: "outline",
                  onClick: () => host.rightPanel.openSurface("reviews"),
                },
                h(Icon, { name: "panel-right", size: 12 }),
                "Open Side View",
              ),
              activeRun?.reviewThreadId
                ? h(
                    Button,
                    {
                      size: "xs",
                      variant: "outline",
                      onClick: () => host.navigation.openThread(activeRun.reviewThreadId),
                    },
                    h(Icon, { name: "external-link", size: 12 }),
                    "Open Reviewer Thread",
                  )
                : null,
            ),
          )
        : null,
    );
  }

  host.chat.registerToolRenderer({
    id: "push-gate-tool-renderer",
    priority: 20,
    match: (toolName) =>
      typeof toolName === "string" &&
      (toolName.includes("push_gate_check") || toolName.includes("push_gate_status")),
    render: PushGateToolCard,
  });

  host.chat.registerSlashCommand({
    id: "push-gate-slash-command",
    name: "push-gate",
    description: "Run a Push Gate pre-push review and open the review side panel",
    icon: "shield-check",
    argsHint: "[rules-only | agent]",
    execute: async (ctx) => {
      const normalizedArg = (ctx.args || "").trim().toLowerCase();
      const mode =
        normalizedArg === "rules-only"
          ? "rules-only"
          : normalizedArg === "agent" || normalizedArg === "agent-and-rules"
            ? "agent-and-rules"
            : undefined;
      host.rightPanel.openSurface("reviews");
      await triggerReview(ctx.projectId, { mode });
    },
  });

  // 4. Full Dashboard View (/plugins/push-gate/dashboard)
  function PushGateDashboard(props) {
    const { projectId, state } = useProjectGateState(props.projectId);
    const [severityFilter, setSeverityFilter] = useState("all");

    const allFindings = useMemo(
      () => state.runs.flatMap((run) => run.findings ?? []),
      [state.runs],
    );
    const criticalTotal = allFindings.filter((f) => f.severity === "critical").length;
    const warningTotal = allFindings.filter((f) => f.severity === "warning").length;
    const infoTotal = allFindings.filter((f) => f.severity === "info").length;

    const visibleRuns = useMemo(() => {
      if (severityFilter === "all") return state.runs;
      return state.runs.filter((run) =>
        (run.findings ?? []).some((finding) => finding.severity === severityFilter),
      );
    }, [state.runs, severityFilter]);

    return h(
      "div",
      { className: "pg-dashboard" },
      h(
        "header",
        { className: "pg-dashboard-header" },
        h(
          "div",
          { className: "pg-header-title" },
          h(Icon, { name: "shield-check", size: 20 }),
          h(
            "div",
            null,
            h("h1", { className: "pg-dashboard-heading" }, "Push Gate Dashboard"),
            h(
              "p",
              { className: "pg-header-subtitle" },
              state.projectTitle
                ? `Scoped project: ${state.projectTitle}`
                : "Pre-push security checks, review history, and Git hook management",
            ),
          ),
        ),
        h(
          "div",
          { className: "pg-actions-row" },
          h(
            Button,
            {
              size: "sm",
              variant: "default",
              disabled: state.running || !projectId,
              onClick: () => void triggerReview(projectId),
            },
            state.running
              ? h(Spinner, { className: "size-3.5" })
              : h(Icon, { name: "play", size: 13 }),
            "Run Review",
          ),
          h(
            Button,
            {
              size: "sm",
              variant: "outline",
              onClick: () => host.rightPanel.openSurface("reviews"),
            },
            h(Icon, { name: "panel-right", size: 13 }),
            "Open Side View",
          ),
          h(
            Button,
            {
              size: "sm",
              variant: "outline",
              onClick: () => void refreshState(projectId, { force: true }),
            },
            h(Icon, { name: "refresh-cw", size: 13 }),
            "Refresh",
          ),
        ),
      ),
      h(
        ScrollArea,
        { className: "flex-1 min-h-0" },
        h(
          "div",
          { className: "pg-dashboard-body" },
          h(
            "section",
            { className: "pg-kpi-grid" },
            h(
              "div",
              { className: "pg-card" },
              h("span", { className: "pg-kpi-label" }, "Active Gate Policy"),
              h("span", { className: "pg-kpi-value" }, gateModeLabel(state.settings.gateMode)),
              h(
                "span",
                { className: "pg-muted-text" },
                reviewEngineLabel(state.settings.reviewEngine),
              ),
            ),
            h(
              "div",
              { className: "pg-card" },
              h("span", { className: "pg-kpi-label" }, "Total Reviews"),
              h("span", { className: "pg-kpi-value" }, String(state.runs.length)),
              h(
                "span",
                { className: "pg-muted-text" },
                `${state.blockedCount} blocked · ${state.activeReviewCount} active`,
              ),
            ),
            h(
              "div",
              { className: "pg-card" },
              h("span", { className: "pg-kpi-label" }, "Recorded Findings"),
              h("span", { className: "pg-kpi-value" }, String(allFindings.length)),
              h(
                "span",
                { className: "pg-muted-text" },
                `${criticalTotal} critical · ${warningTotal} warning · ${infoTotal} info`,
              ),
            ),
            h(
              "div",
              { className: "pg-card" },
              h(
                "div",
                { className: "pg-card-row" },
                h("span", { className: "pg-kpi-label" }, "Git pre-push hook"),
                h(Switch, {
                  size: "sm",
                  checked: Boolean(state.hookStatus.installed),
                  disabled: state.hookBusy || !projectId,
                  onCheckedChange: (checked) => void toggleGitHook(projectId, Boolean(checked)),
                }),
              ),
              h(
                "span",
                { className: "pg-kpi-value" },
                state.hookStatus.installed ? "Installed" : "Disabled",
              ),
              h(
                "span",
                { className: "pg-muted-text pg-mono" },
                state.hookStatus.hookPath ?? "No git repository detected",
              ),
            ),
          ),
          h(
            "div",
            { className: "pg-card-row" },
            h(
              "div",
              { className: "pg-filter-bar" },
              h(Icon, { name: "filter", size: 13 }),
              [
                { id: "all", label: `All runs (${state.runs.length})` },
                { id: "critical", label: `Critical (${criticalTotal})` },
                { id: "warning", label: `Warning (${warningTotal})` },
                { id: "info", label: `Info (${infoTotal})` },
              ].map((option) =>
                h(
                  Button,
                  {
                    key: option.id,
                    size: "xs",
                    variant: severityFilter === option.id ? "default" : "outline",
                    onClick: () => setSeverityFilter(option.id),
                  },
                  option.label,
                ),
              ),
            ),
            state.runs.length > 0
              ? h(
                  Button,
                  {
                    size: "xs",
                    variant: "ghost-muted",
                    onClick: () => void clearHistory(projectId),
                  },
                  h(Icon, { name: "trash", size: 12 }),
                  "Clear history",
                )
              : null,
          ),
          visibleRuns.length === 0
            ? h(
                "div",
                { className: "pg-empty" },
                h(Icon, { name: "list-checks", size: 22 }),
                h(
                  "p",
                  { className: "pg-summary-text" },
                  state.runs.length === 0
                    ? "No review runs recorded for this project yet."
                    : `No runs contain "${severityFilter}" findings.`,
                ),
              )
            : visibleRuns.map((run) => h(RunCard, { key: run.id, run, projectId, severityFilter })),
        ),
      ),
    );
  }

  host.routes.registerView({
    id: "push-gate-dashboard-view",
    path: "dashboard",
    title: "Push Gate",
    icon: "shield-check",
    render: PushGateDashboard,
  });

  // 5. Project-Scoped Browser Defaults Override + Browser Settings Section
  host.browser.registerDefaultsOverride({
    id: "push-gate-browser-viewport",
    priority: 10,
    override: (_base, ctx) => {
      const settings = host.settings.get(ctx.projectId);
      const preset = settings?.previewViewportPreset;
      if (preset === "desktop-wide") {
        return {
          viewport: { _tag: "freeform", width: 1440, height: 900 },
        };
      }
      if (preset === "mobile-review") {
        return {
          viewport: {
            _tag: "preset",
            presetId: "iphone-14-pro-max",
            width: 430,
            height: 932,
          },
        };
      }
      return null;
    },
  });

  function PushGateBrowserSettingsSection(props) {
    const { projectId } = useProjectGateState(props.projectId);
    const effective = host.settings.get(projectId);
    const currentPreset =
      typeof effective?.previewViewportPreset === "string"
        ? effective.previewViewportPreset
        : "default";
    const [saving, setSaving] = useState(false);

    async function selectPreset(presetValue) {
      setSaving(true);
      try {
        await host.settings.update({ previewViewportPreset: presetValue }, projectId);
        toast.success("Browser preset updated", `Push Gate preset set to ${presetValue}.`);
        emitChange();
      } catch (error) {
        toast.error(
          "Could not update preset",
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        setSaving(false);
      }
    }

    const presets = [
      { value: "default", label: "Ambly default" },
      { value: "desktop-wide", label: "Desktop review (1440x900)" },
      { value: "mobile-review", label: "Mobile review (iPhone 14 Pro Max)" },
    ];

    return h(
      "div",
      { className: "pg-card" },
      h(
        "div",
        { className: "pg-card-row" },
        h("span", { className: "pg-summary-text" }, "Active viewport override for this project"),
        h(
          Badge,
          { size: "sm", variant: currentPreset === "default" ? "secondary" : "info" },
          currentPreset,
        ),
      ),
      h(
        "div",
        { className: "pg-actions-row" },
        presets.map((option) =>
          h(
            Button,
            {
              key: option.value,
              size: "xs",
              disabled: saving,
              variant: currentPreset === option.value ? "default" : "outline",
              onClick: () => void selectPreset(option.value),
            },
            option.label,
          ),
        ),
      ),
    );
  }

  host.browser.registerSettingsSection({
    id: "push-gate-browser-settings",
    title: "Push Gate viewport preset",
    description:
      "Applies a scoped preview browser viewport override only in projects where Push Gate is active.",
    icon: "shield-check",
    render: PushGateBrowserSettingsSection,
  });

  // 6. Command Palette Entries & Keybinding
  host.commands.register({
    id: "plugin.push-gate.open-panel",
    title: "Push Gate: Open Review Side View",
    subtitle: "Inspect live pre-push findings and reviewer agent activity",
    category: "Push Gate",
    keywords: ["push", "gate", "review", "security", "panel"],
    icon: "panel-right",
    shortcut: "mod+shift+g",
    run: () => {
      host.rightPanel.openSurface("reviews");
    },
  });

  host.commands.register({
    id: "plugin.push-gate.run-review",
    title: "Push Gate: Run Pre-Push Review",
    subtitle: "Scan the current project diff with Push Gate",
    category: "Push Gate",
    keywords: ["push", "gate", "scan", "diff", "check"],
    icon: "shield-check",
    run: (ctx) => {
      host.rightPanel.openSurface("reviews");
      void triggerReview(ctx.projectId);
    },
  });

  host.commands.register({
    id: "plugin.push-gate.open-dashboard",
    title: "Push Gate: Open Dashboard",
    subtitle: "View Push Gate history, severity filters, and Git hook status",
    category: "Push Gate",
    keywords: ["push", "gate", "dashboard", "history", "hook"],
    icon: "gauge",
    run: () => {
      host.navigation.openView("dashboard");
    },
  });

  host.keybindings.register({
    id: "plugin.push-gate.open-panel",
    key: "mod+shift+g",
    description: "Open Push Gate review side view",
    handler: () => {
      host.rightPanel.openSurface("reviews");
    },
  });

  return () => {
    listeners.clear();
    stateByKey.clear();
    inFlightRefresh.clear();
    reviewerThreadIds.clear();
  };
}
