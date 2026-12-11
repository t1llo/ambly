# Plugins

Plugins extend Ambly across the server and the UI. A single plugin can add agent MCP tools, inject scoped agent instructions, gate Git pushes, launch review agents, register custom right-panel views, customize the sidebar and chat header, override browser defaults, add commands and shortcuts, and apply scoped CSS.

Plugins run directly on your host environment and stream their client code and styles to Desktop, Web (`app.t3.codes`, LAN, Tailscale, and T3 Connect), and declarative badges/actions to Mobile.

## Install a plugin

Open **Settings -> Plugins** on the environment you want to extend. You can install plugins from four sources:

- **Built-in examples**: Install bundled templates such as **Push Gate** in one click.
- **Local folder (copy)**: Copies a folder containing `ambly-plugin.json` into your host's plugins folder (`~/.t3/plugins`, or `T3CODE_PLUGINS`).
- **Link local folder (dev mode)**: Symlinks a plugin directory on disk. Ambly watches linked folders and hot-reloads both server and client code automatically whenever you save a file.
- **Git repository**: Clones a Git URL (with an optional branch/tag `ref` and `subdir` for monorepos). Use **Update from source** later to pull newer commits.

### Share plugins with a team

Repositories can ship or recommend plugins so teammates get the same workflow automatically:

1. **Checked-in repo plugins**: Place plugins inside `.ambly/plugins/<plugin-id>/ambly-plugin.json` in your repository.
2. **Declared in `t3.json`**: Add a `plugins` array to your project's root `t3.json`:

```json
{
  "plugins": [
    {
      "id": "push-gate",
      "path": ".ambly/plugins/push-gate"
    },
    {
      "id": "team-checks",
      "gitUrl": "https://github.com/acme/ambly-plugins.git",
      "ref": "main",
      "subdir": "plugins/team-checks"
    }
  ]
}
```

Repository-discovered plugins are shown as **Untrusted** until you explicitly trust and enable them.

## Scope and settings

Every plugin has an activation **scope**:

- **Global**: Active across all projects on that environment.
- **Selected projects**: Active only for the projects you choose.

Project scoping is enforced everywhere. When a plugin is scoped to specific projects, its RPC methods, MCP tools, agent instructions, Git push gates, sidebar cards, chat banners, browser overrides, keybindings, and CSS stylesheets apply only to those projects. Switching to an unscoped project removes those UI slots and styles immediately.

Plugins can declare a `settingsSchema` in `ambly-plugin.json` (`boolean`, `string`, `textarea`, `number`, `select`, and `multiselect` fields). Ambly renders the settings form automatically under **Settings -> Plugins**, and fields marked `"projectOverridable": true` can be customized per project.

## Flagship example: Push Gate

Ambly ships with the **Push Gate** example plugin (`examples/plugins/push-gate`) to show every major plugin capability working together:

- **Pre-push security and quality gate**: Scans added diff lines for private keys, cloud/API tokens, committed `.env` files, unresolved merge conflicts, accidental debugger statements, focused `.only` tests, large additions, and custom `blockedPatterns`.
- **Optional Ambly reviewer agent**: When `reviewEngine` is set to `agent-and-rules` and your project has a default model configured, Push Gate launches a dedicated reviewer thread (`Push Gate Review: <branch>`) and streams its status and summary live into the side panel.
- **Git `pre-push` hook management**: Toggle Ambly's local `.git/hooks/pre-push` hook from the Push Gate side panel or Dashboard so terminal `git push` runs the exact same gate as pushes from Ambly (existing hooks are backed up and chained).
- **Deep UI integration**: Adds the **Push Gate** right-panel surface (`Mod+Shift+G`), a scoped sidebar status card, a **Push Gate** Dashboard view (`/plugins/push-gate/dashboard`), a live chat header pill, a composer banner when a push is running or blocked, rich inline verdict cards for `push_gate_check` and `push_gate_status` tool calls, `/push-gate` slash command, and a project-scoped preview browser viewport preset.

## Build your own plugin

Plugins require no bundler or build step. A plugin directory contains a manifest plus native ES modules:

```text
my-plugin/
  ambly-plugin.json
  server.mjs      # Optional: Node native ESM
  client.mjs      # Optional: Browser native ESM (no bare module imports)
  styles.css      # Optional: Scoped CSS loaded while the plugin is active
```

### Manifest (`ambly-plugin.json`)

```json
{
  "id": "my-plugin",
  "name": "My Plugin",
  "version": "1.0.0",
  "description": "Adds a custom check and side panel.",
  "icon": "shield-check",
  "defaultScope": { "kind": "projects" },
  "server": { "entry": "server.mjs" },
  "client": { "entry": "client.mjs", "styles": ["styles.css"] },
  "capabilities": [
    "server:rpc",
    "server:events",
    "server:mcp",
    "server:storage",
    "ui:right-panel",
    "ui:commands"
  ],
  "settingsSchema": [
    {
      "key": "strictMode",
      "type": "boolean",
      "label": "Strict mode",
      "default": true,
      "projectOverridable": true
    }
  ]
}
```

### Server plugin API (`server.mjs`)

Export `activate(host)` (and optionally `deactivate()`). Every registration returns a disposer and is also cleaned up automatically on reload or disable.

- `host.log.{debug,info,warn,error}(message, data?)`: Writes structured logs visible in **Settings -> Plugins**.
- `host.getSettings(projectId?)` and `host.onSettingsChange(cb)`: Read effective settings (schema defaults + global settings + project overrides).
- `host.isActiveForProject(projectId)` and `host.getActiveProjectIds()`: Inspect active scope.
- `host.storage.{get,set,delete,list}(key, scopeKey?)`: Persistent SQLite-backed KV store scoped to your plugin.
- `host.rpc.handle(method, (payload, ctx) => result)`: Register custom RPC endpoints callable from `client.mjs`.
- `host.events.emit(channel, payload, target?)`: Push real-time events to connected clients.
- `host.http.route(method, subPath, handler)`: Expose authenticated HTTP endpoints under `/api/plugins/<id>/ext/...`.
- `host.orchestration`: `subscribe`, `listProjects`, `getProject`, `listThreads`, `getThread`, `launchThread`, `sendMessage`, and `interruptThread`.
- `host.mcp.registerTool({ name, description, inputSchema, handler })`: Expose scoped MCP tools automatically to coding agents in active projects.
- `host.agent.registerInstructions((ctx) => string | null)`: Inject concise, scoped system instructions for agents in active projects.
- `host.git`: `registerPushGate(gateId, handler)`, `installPrePushHook(cwd)`, `uninstallPrePushHook(cwd)`, `getPrePushHookStatus(cwd)`, and `runGit(cwd, args)`.
- `host.ui`: `setBadge`, `removeBadge`, and `registerAction` for declarative badges and actions that also work on Mobile.

### Client plugin API (`client.mjs`)

Export `activate(host)` (and optionally return a cleanup function or export `deactivate()`). Do not use bare module specifiers such as `import React from "react"`; use the primitives provided on `host` instead so the module loads cleanly in Desktop, Web, and tunneled remote sessions.

- **UI primitives**: `host.React`, `host.h` (`React.createElement`), `host.Fragment`, `host.ui` (`Button`, `Badge`, `Input`, `Textarea`, `Switch`, `Spinner`, `Separator`, `ScrollArea`, `cn`), `host.icons`, and `host.toast`.
- **Sidebar**: `host.sidebar.registerSection` (`placement`: `"top" | "above-projects" | "below-projects" | "bottom"`), `registerNavItem`, `registerFooterPill`, `registerThreadBadge`, `registerContextAction`, and `registerOverride`.
- **Right panel & thread details**: `host.rightPanel.{registerSurface, openSurface, closeSurface}` and `host.threadDetails.registerBlock`.
- **Chat**: `host.chat.{registerHeaderWidget, registerBanner, registerComposerAction, registerSlashCommand, registerMessageAction, registerToolRenderer, registerSubagentDecorator}`.
- **Routes & overlays**: `host.routes.registerView` (mounted at `/plugins/<pluginId>/<path>` or as a modal) and `host.overlays.registerGlobalHost`.
- **Built-in browser**: `host.browser.{registerDefaultsOverride, registerSettingsSection, registerToolbarAction, registerLinkInterceptor}`.
- **Settings, commands, shortcuts, and styles**: `host.settings.{registerPage, registerProjectSection, get, update}`, `host.commands.{register, openPalette}`, `host.keybindings.register`, and `host.styles.add`.
- **Runtime & server bridge**: `host.context.{get, subscribe}`, `host.navigation.{openView, openRoute, openThread, openExternal}`, `host.server.{call, runAction, onEvent, fetchAssetText}`, and `host.app.{getProjects, getActiveProject, getThreads, getActiveThread, isActiveForProject}`.

### Styling tips

- Use Ambly's theme CSS variables (`var(--background)`, `var(--foreground)`, `var(--card)`, `var(--border)`, `var(--muted)`, `var(--muted-foreground)`, `var(--accent)`, `var(--primary)`, `var(--success)`, `var(--warning)`, `var(--destructive)`, `var(--info)`) so your UI adapts cleanly to light, dark, and custom themes.
- Avoid continuously repainting CSS animations so high-refresh displays stay cool and responsive.
