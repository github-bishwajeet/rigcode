<img src="apps/web/public/icon.svg" width="64" height="64" alt="">

# Rig

> **Rig is in public beta.** It's used every day, but expect rough edges. Please
> [report what breaks](https://github.com/github-bishwajeet/rigcode/issues/new/choose).

**Every coding agent CLI in one app, and in your pocket.** Rig runs Claude Code, Codex, Gemini CLI,
OpenCode and Cursor on your own machine, with their own sign-in. You see their edits as they
happen and approve each change before it runs. You can also follow and approve from your phone.

<img src="docs/screenshot.webp" alt="Rig with Claude Code, Codex, Cursor and OpenCode threads in the sidebar, an agent reply open, and the Changes panel showing the diff with commit and pull request buttons">

- **One window for every agent.** Pick the agent and model per thread and switch whenever you like.
  Rig drives the CLIs you already use, so your plans, limits and API keys stay the same.
- **You stay in control.** Ask first mode pauses on every file edit and command. Diffs are
  highlighted, and the Changes panel commits, pushes and opens pull requests.
- **Agents in parallel.** Give a thread its own Git worktree so agents never edit the same files,
  then merge it back with one click.
- **Your phone as a remote, anywhere.** The Android app shows the same threads. Approve edits and
  send follow-ups from the couch or the train while the agents run on your computer.
- **Free models that run on your computer.** Local models installs a short list of open models
  (Qwen, Llama, gpt-oss, Devstral) through [Ollama](https://ollama.com), shows the disk and memory
  each needs, and offers them in OpenCode. No account and nothing leaves your machine.
- **Activity.** Live CPU, memory and disk, the apps using the most, and suggestions with a Quit
  button. Rig only quits your own apps, never system processes or itself.
- **Clean up.** Finds space you can free without losing work: worktrees of finished threads,
  build output and dependencies Git ignores, developer and app caches (npm, Gradle, Xcode,
  Chrome, Electron apps), old installers, what Docker can prune, emulators, old agent versions,
  the Trash and local models. A Largest files tab lists your biggest videos, archives and other
  files by type. Nothing goes until you pick it and confirm.
- **Save tokens.** A switch at the top of each thread asks the agent to read only what it needs
  and keep replies short, with the same model and effort. Each reply shows its own cost and
  tokens, and a long conversation offers to start fresh from a summary.
- **Branch from any reply.** Continue in a new thread from that point. Claude Code and Codex fork
  their own session, so nothing is sent again.
- **Review requests.** When someone asks one of your GitHub accounts to review a pull request,
  Rig shows it with two buttons: AI review (an agent reviews it in a new thread, without posting
  anything) and Review on GitHub.
- **The rig-code GitHub App.** Install [rig-code](https://github.com/apps/rig-code) on your repos
  and sign in under Settings → Integrations. Pull requests from Rig are then opened by
  rig-code[bot], and agents post comments and reviews as it with `rig-gh`. Commits made in Rig
  credit rig-code[bot] next to you and the agent; a switch turns that off.
- **Local and free.** Threads live in a SQLite file on your machine. Rig is open source and has no
  paid tier.

## Install

**Mac (Apple Silicon)**, with [Homebrew](https://brew.sh):

```sh
brew install --cask github-bishwajeet/rig/rig
```

Or without Homebrew:

```sh
curl -fsSL https://raw.githubusercontent.com/github-bishwajeet/rigcode/main/scripts/install-mac.sh | sh
```

Both install into Applications and skip the "could not verify" prompt, which appears because Rig
isn't notarized by Apple yet. Prefer a disk image? Download
[Rig-macOS-arm64.dmg](https://github.com/github-bishwajeet/rigcode/releases/latest/download/Rig-macOS-arm64.dmg),
then open it once from **System Settings → Privacy & Security → Open Anyway**.

**Windows (preview, x64):** download
[Rig-windows-x64.zip](https://github.com/github-bishwajeet/rigcode/releases/latest/download/Rig-windows-x64.zip),
unzip it and run `Rig.exe`. This build is new and lightly tested, so please
[report anything that breaks](https://github.com/github-bishwajeet/rigcode/issues).

**Android:** install
[Rig-android.apk](https://github.com/github-bishwajeet/rigcode/releases/latest/download/Rig-android.apk),
then sign in with the same Google or GitHub account as on your computer (or scan the pairing code
in **Settings → Phone on Wi‑Fi**) while both are on the same Wi‑Fi. To keep using it away from
home, turn on **Reach this Mac away from Wi‑Fi** in the same settings, or put both devices on
[Tailscale](https://tailscale.com), which Rig picks up by itself.

Rig updates itself in the background. Updates are usually a megabyte or two.

## Supported agents

On first launch a setup guide checks each agent, runs the install and sign-in commands for you,
and turns each one green as soon as it works.

| Agent           | Install                                        | Sign in                                         | Before each action        |
| --------------- | ---------------------------------------------- | ----------------------------------------------- | ------------------------- |
| **Claude Code** | downloaded by Rig                              | `claude auth login`, API key, Bedrock or Vertex | Ask first or Auto-approve |
| **Codex**       | `npm install -g @openai/codex`                 | `codex login`                                   | Ask first or Auto-approve |
| **Gemini CLI**  | `npm install -g @google/gemini-cli`            | run `gemini` once, or `GEMINI_API_KEY`          | Ask first or Auto-approve |
| **OpenCode**    | `npm install -g opencode-ai`                   | none needed for free models                     | Ask first or Auto-approve |
| **Cursor**      | `curl https://cursor.com/install -fsS \| bash` | `cursor-agent login`                            | Read-only or Auto-approve |

Cursor's headless mode can't ask before each action, so Rig runs it read-only unless you switch
the thread to Auto-approve.

## Privacy

Your threads, history and settings stay in `~/.rigcode` on your machine. Each agent talks to its
own service exactly as it does in a terminal. Rig sends nothing else unless you opt in:

- **Usage counts (off until you say yes):** once a day, a random install id, the Rig version, your
  OS and which agents are ready. Never paths, prompts, code or account details. Toggle it in
  **Settings → About**.
- **Crash reports (off until you say yes):** when Rig itself hits an unexpected error, the error
  and where in Rig's code it happened, with home paths, names, emails and keys removed. Never
  prompts, code or files. Toggle it in **Settings → About**.
- **Rig account (optional):** only used so your phone can find your computer.
- **Local models:** downloaded from Ollama's library, which checks each file's sha256. Prompts go
  to Ollama on your own machine only.
- **Relay (off until you turn it on):** when the phone is away from your Wi‑Fi, its messages go
  through `relay.jeetstack.com` (`apps/relay`). They (chat images included) are end-to-end encrypted with a
  key only your computer and your paired phones have, so the relay can't read or change them.
- **GitHub App (optional):** your GitHub sign-in is traded at `github.jeetstack.com` (`apps/github`)
  for short-lived one-repo tokens. That service stores nothing.

The full policy is at [rig.jeetstack.com/privacy](https://rig.jeetstack.com/privacy).

## Developing Rig

Requirements: **Node 24** (22.13+ works), **Bun 1.3+**, and at least one agent signed in.

```sh
nvm use          # switches to Node 24 (from .nvmrc)
bun install
bun dev          # server + UI with hot reload, at http://127.0.0.1:5173
bun dev:desktop  # the same inside the desktop window
```

Something not working? `bun run doctor` checks Node, SQLite, the data folder and every agent
(`-- --live` also sends one tiny test prompt to Claude).

**Packaging:** `bun run package:desktop` builds `Rig.app` and a `.dmg` in `apps/desktop/release/`.
`RIG_PLATFORM=win32 RIG_ARCH=x64 bun run --cwd apps/desktop package` builds the Windows zip. The
Claude binary isn't inside the app: Rig downloads it on first launch into `~/.rigcode/runtime/`,
checks its SHA-256, and falls back to Anthropic's npm package if GitHub is unreachable.

**Phone app:** `apps/mobile` is a thin Expo shell that shows `apps/web` in a WebView. Build the APK
with `node apps/mobile/scripts/build-android.mjs`. Accounts use Clerk: copy `.env.example` to
`.env`, `apps/web/.env` and `apps/mobile/.env` and set the Clerk keys.

**Releasing:** build the desktop app (and the Windows zip), push the `vX.Y.Z` tag, then run
`node scripts/release.mjs --notes notes.md`, and attach the APK with
`node scripts/attach-mobile-release.mjs --android <apk> --tag vX.Y.Z`. Update packs that an earlier
release already published are reused instead of uploaded again.

## Commands

| Command                              | What it does                                                            |
| ------------------------------------ | ----------------------------------------------------------------------- |
| `bun dev`                            | Run server + UI in dev mode (hot reload)                                |
| `bun dev:desktop`                    | Same, inside the desktop window                                         |
| `bun run package:desktop`            | Build `Rig.app` and a `.dmg`                                            |
| `bun run start`                      | Build the UI and serve everything from one port (http://127.0.0.1:4580) |
| `bun run doctor`                     | Check your setup                                                        |
| `bun run test`                       | Run tests (uses a fake agent, no tokens spent)                          |
| `bun run typecheck` / `bun run lint` | Type-check / lint everything                                            |

## How it works

```
apps/web (React)  ──WebSocket──►  apps/server (Node)  ──► Claude Code   (Agent SDK)
                                        │                ├► Codex         (codex app-server, JSON-RPC)
                                        │                ├► Gemini CLI    (ACP)
                                        │                ├► OpenCode      (ACP)
                                        │                └► Cursor        (cursor-agent stream-json)
                                        └─ SQLite (built-in node:sqlite) at ~/.rigcode/rig.db
apps/desktop (Electron) runs the same server in the background and shows the UI in a window
```

- The UI sends **commands** (`turn.send`, `approval.respond`, …); the server streams back
  **events**. Every event is stored with a sequence number, so restarts and reconnects replay
  exactly what was missed.
- Shared message types live in `packages/contracts`. Each agent has an adapter in
  `apps/server/src/providers/` that translates its protocol into the same events, and every adapter
  must pass the shared contract tests in `apps/server/test/contract.test.ts`.
- **Worktrees:** a thread can get its own Git worktree on a `rig/…` branch, so agents working in
  parallel never touch each other's files or yours. The Changes panel commits there, merges the
  branch back into the branch it started from (never leaving your checkout half merged), and can
  bring in new commits from that branch.
- **Threads** can be renamed, archived, and searched by title or message text (⌘K).
- **Ask first** mode (the default) pauses on every file edit or command for your approval.
  **Auto-approve** lets the agent run them without asking. Approval buttons come from the agent
  (e.g. "Allow for this session").

## Configuration

| Env var                     | Default            | Purpose                                                                            |
| --------------------------- | ------------------ | ---------------------------------------------------------------------------------- |
| `RIG_DATA_DIR`              | `~/.rigcode`       | Where the database lives                                                           |
| `RIG_PORT`                  | `4580`             | Server port (falls back to the next free one if busy)                              |
| `RIG_PROVIDER`              | `claude`           | Set to `fake` to simulate every agent without spending tokens                      |
| `RIG_AGENT_IDLE_TIMEOUT_MS` | `1800000` (30 min) | Stop a turn when the agent is silent this long (time waiting on you doesn't count) |
| `RIG_MAX_RUNNING_TURNS`     | `8`                | Most turns running at once across all threads                                      |

## Security

The server listens on `127.0.0.1` and only accepts Rig's own page: other web pages, including
other local ports, are refused, and files Rig previews are served sandboxed so they can't run
scripts.
When phone pairing is on it also listens on your local network, and every connection from another
device needs the pairing code or a sign-in to the same Rig account; repeated wrong codes lock that
address out for five minutes. Agents run with your user's permissions inside the project folder,
so keep **Ask first** on for projects you care about. Codex in Ask first mode also runs inside its own workspace sandbox.
An agent can read anything your user can, including Rig's data folder, so treat what you let an
agent run as you would a script you run yourself.

## Contributing

Rig is free for everyone and stays that way: it never depends on a paid service. Bug reports,
ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and if you work with
an AI agent, [AGENTS.md](AGENTS.md) for the rules it must follow. Please report security problems
privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
