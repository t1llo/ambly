# Push Gate (Ambly Example Plugin)

Push Gate is the bundled reference plugin demonstrating Ambly's full server and client plugin host APIs with zero build step.

## What it demonstrates

- **Server (`server.mjs`, native ESM)**:
  - Persistent per-project review history and SHA override approvals via `host.storage`
  - Git diff scanning (secrets, merge conflicts, custom blocked patterns, debugger leftovers, large additions) using `host.git.runGit`
  - Real Git push interception via `host.git.registerPushGate("push-gate", ...)` and local `.git/hooks/pre-push` management via `host.git.installPrePushHook` / `uninstallPrePushHook`
  - Optional Ambly reviewer agent launch via `host.orchestration.launchThread` with live streaming status via `host.orchestration.subscribe`
  - Scoped MCP tools (`push_gate_check`, `push_gate_status`) and scoped agent instructions (`host.agent.registerInstructions`)
  - Custom RPC handlers (`getState`, `runReview`, `approveOverride`, `toggleGitHook`, `clearHistory`), real-time events (`review-updated`, `hook-updated`), and cross-client declarative badges & actions (`host.ui.setBadge`, `host.ui.registerAction`)
- **Client (`client.mjs` + `styles.css`, zero bare imports)**:
  - Right panel side view (`host.rightPanel.registerSurface`) with live reviewer activity, Git hook toggle, and override approval
  - Sidebar scoped card (`host.sidebar.registerSection`), navigation item (`host.sidebar.registerNavItem`), and reviewer thread badge (`host.sidebar.registerThreadBadge`)
  - Chat header pill (`host.chat.registerHeaderWidget`), composer warning/running banner (`host.chat.registerBanner`), custom MCP tool verdict card (`host.chat.registerToolRenderer`), and `/push-gate` slash command (`host.chat.registerSlashCommand`)
  - Full Dashboard view (`host.routes.registerView` at `/plugins/push-gate/dashboard`)
  - Project-scoped browser viewport preset override (`host.browser.registerDefaultsOverride`) and Browser Settings section (`host.browser.registerSettingsSection`)
  - Command palette commands (`host.commands.register`), shortcut (`Mod+Shift+G` via `host.keybindings.register`), and project-scoped CSS (`styles.css`)

## Try it

1. Open **Settings -> Plugins** in Ambly.
2. Under **Built-in examples**, install **Push Gate** (or link `examples/plugins/push-gate` directly using **Link local folder** for live hot-reload while editing).
3. Scope **Push Gate** to one or more projects and enable it.
4. Open the Push Gate side panel with `Mod+Shift+G` (or run `/push-gate` in chat), toggle the Git `pre-push` hook if you also want terminal `git push` intercepted, and click **Run Review**.

## Project structure

```text
examples/plugins/push-gate/
  ambly-plugin.json   # Manifest, capabilities, and settings schema
  server.mjs          # Node native ESM server plugin entry
  client.mjs          # Browser native ESM client plugin entry (no bundler needed)
  styles.css          # Theme-aware scoped stylesheet
```
