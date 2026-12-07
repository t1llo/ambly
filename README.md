<p align="center">
  <img src="./assets/prod/black-macos-1024.png" width="96" height="96" alt="Ambly icon" />
</p>

<h1 align="center">Ambly</h1>

<p align="center">A private, local-first desktop app for driving coding agents.</p>

<p align="center">
  Ambly is an unofficial personal fork of <a href="https://github.com/pingdotgg/t3code">T3 Code</a>.
  It is not affiliated with or endorsed by T3 Tools, Inc.
</p>

<p align="center">
  <a href="https://github.com/t1llo/ambly/releases/latest"><strong>Download for macOS</strong></a> ·
  <a href="./docs/README.md">Docs</a> ·
  <a href="https://github.com/pingdotgg/t3code">Upstream</a>
</p>

Ambly runs the coding agents already installed on your machine (Claude Code, Codex, OpenCode, Antigravity, Kiro, Pi and any [ACP](./docs/user/providers-acp.md) agent) behind one fast interface. It keeps everything T3 Code does well and changes two things: nothing leaves your computer unless you cause it, and it adds a handful of workflow features.

## How it differs from T3 Code

**Private by default**

- No product analytics, relay traces or crash reports.
- No T3 Connect, no Clerk sign-in, no favicon or remote image lookups, no model manifest or price table downloads.
- No automatic downloads of headless Chrome or of the remote SSH runtime. Ambly uses what is already installed.
- The only outbound request Ambly makes on its own is the hourly update check against this repo's GitHub releases.

**Added features**

- **Separate install.** Own app identity, data in `~/.ambly`, `ambly` command (alias `amb`). It runs next to T3 Code without touching `~/.t3`.
- **Import from T3 Code.** On first launch, or later from the command line, Ambly copies your T3 Code conversations into its own database. Your T3 Code data is only read, never changed.
- **VS Code diffs.** Diffs use VS Code's default dark and light colors (you can switch back in Settings). The diff panel shows recent commits when a branch has none of its own.
- **Local usage counter.** Ambly counts which features you use and writes the counts to a local file, so you can see what you never touch. Turn it off or reset it in Settings, General.

## Install

Download the latest `.dmg` from [Releases](https://github.com/t1llo/ambly/releases/latest) (Apple silicon) and drag Ambly into Applications. Ambly updates itself from the same releases page.

The build is signed with a self-signed certificate rather than an Apple Developer ID, so macOS blocks the first launch. Open System Settings, Privacy & Security, and click **Open Anyway** next to Ambly. Updates after that install without the prompt.

Ambly needs at least one agent that is installed and signed in, for example [Claude Code](https://claude.com/product/claude-code) (`claude auth login`) or [Codex CLI](https://developers.openai.com/codex/cli) (`codex login`). [Provider setup](./docs/user/install.md#providers) covers each agent.

## Build and release

Set up the checkout with the [development runbook](./docs/operations/00_development.md#first-checkout), then:

```bash
node scripts/ambly-release.ts --build-only   # signed dmg in release/, nothing published
node scripts/ambly-release.ts                # build and publish a GitHub release
```

Before publishing, bump `version` in `apps/desktop/package.json` and push `main`. The script signs with the `Ambly Local Signing` keychain identity (override with `AMBLY_MAC_SIGN_IDENTITY`). Installed copies only accept updates signed by that same identity.

## Staying in sync with upstream

Ambly is a set of commits on top of `pingdotgg/t3code` `main`. To sync, rebase onto upstream and push with `git push --force-with-lease origin main`. Privacy switches are settings defaults or small flags (see `packages/shared/src/forkFeatures.ts`) so rebases stay easy.

## License and trademarks

The source code is licensed under the [MIT License](./LICENSE), inherited from T3 Code.

The T3 Code name, wordmark, logos and icons belong to T3 Tools, Inc. and are not covered by the license. Ambly uses its own name and icon. See [TRADEMARK.md](./TRADEMARK.md) for the upstream policy.
