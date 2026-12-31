<img src="apps/web/public/icon.svg" width="64" height="64" alt="">

# Rig

**Every coding agent CLI in one app, and in your pocket.** Rig runs Claude Code, Codex, Gemini CLI,
OpenCode, Cursor and six more on your own machine, with their own sign-in. You see their edits as they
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

## Requirements

- **Mac:** macOS 13 (Ventura) or later on Apple Silicon.
- **Windows (preview):** Windows 10 or later, x64.
- **Android (optional remote):** Android 7 or later.
- **Rig on the web (optional remote):** any modern browser, connecting to a computer running Rig.
- At least one [supported agent](#supported-agents) signed in. Claude Code is downloaded by Rig.
  No paid plan? OpenCode's free models and the open models in **Local models** need none.
- Git, for diffs and commits. The setup guide offers to install it.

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
[Rig-android.apk](https://github.com/github-bishwajeet/rigcode/releases/latest/download/Rig-android.apk).
On your computer, open **Settings → Mobile** and turn on **Allow phones on Wi‑Fi**. Then sign in
on the phone with the same Google or GitHub account as on your computer, or scan the QR code shown
there, while both are on the same Wi‑Fi. To keep using it away from home, turn on **Reach this Mac
away from Wi‑Fi** in the same place, or put both devices on [Tailscale](https://tailscale.com),
which Rig picks up by itself.

## Rig on the web

[app.rig.jeetstack.com](https://app.rig.jeetstack.com) is the same interface in a browser, for
an iPhone, a work laptop or any other device. On your computer, open **Settings → Mobile**, turn on
**Allow phones on Wi‑Fi** and **Reach this Mac away from Wi‑Fi**, then open the **Use Rig in a
browser** link on the other device (or paste it into the page). The browser keeps that link in its
local storage and talks to your computer only through the end-to-end encrypted relay. Anyone with
the link can use Rig on your computer, so keep it to yourself; making a new code turns old links
off. The agents still run on your computer, so it has to be on.

## Updates

The desktop app checks GitHub for a new release shortly after it starts and then every four
hours. It downloads only the parts that changed (usually a megabyte or two), checks them against
SHA-256 hashes, and installs the update when you click **Restart to update** or the next time you
quit Rig. **Settings → About** shows the version and has a manual check. On a Mac, updates only
install when Rig is in your Applications folder. There is no switch to turn automatic updates off
yet. If you need to stay on one version, run Rig from outside Applications (for example straight
from the disk image) and it only tells you about new versions. The Android app checks the same
release list and offers the new APK.

## Supported agents

On first launch a setup guide checks each agent, runs the install and sign-in commands for you,
and turns each one green as soon as it works.

| Agent           | Install                                                                                     | Sign in                                         | Before each action        |
| --------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------- |
| **Claude Code** | downloaded by Rig                                                                           | `claude auth login`, API key, Bedrock or Vertex | Ask first or Auto-approve |
| **Codex**       | `npm install -g @openai/codex`                                                              | `codex login`                                   | Ask first or Auto-approve |
| **Gemini CLI**  | `npm install -g @google/gemini-cli`                                                         | run `gemini` once, or `GEMINI_API_KEY`          | Ask first or Auto-approve |
| **OpenCode**    | `npm install -g opencode-ai`                                                                | none needed for free and local models           | Ask first or Auto-approve |
| **Cursor**      | `curl https://cursor.com/install -fsS \| bash`                                              | `cursor-agent login`                            | Read-only or Auto-approve |
| **Pi**          | `npm install -g @earendil-works/pi-coding-agent pi-acp`                                     | run `pi` and use `/login`, or an API key        | Ask first or Auto-approve |
| **Kiro**        | `curl -fsSL https://cli.kiro.dev/install \| bash`                                           | `kiro-cli login`                                | Ask first or Auto-approve |
| **fx**          | `curl -fsSL https://fx.sh/setup.sh \| bash`                                                 | `fx login`                                      | Ask first or Auto-approve |
| **Grok**        | `curl -fsSL https://x.ai/cli/install.sh \| bash`                                            | `grok login`                                    | Ask first or Auto-approve |
| **Muse**        | `curl -fsSL https://dev.meta.ai/install.sh \| sh`, then `npm install -g @brokkai/muse-acp` | run `muse` once                                 | Ask first or Auto-approve |
| **Antigravity** | `curl -fsSL https://antigravity.google/cli/install.sh \| bash`                              | run `agy` once                                  | Ask first or Auto-approve |

New threads start in **Ask first**. Cursor's headless mode can't ask before each action, so in
Ask first Rig runs it read-only unless you switch the thread to Auto-approve. Change the default
for new threads in **Settings → General → Approvals**.

## Privacy

Your threads, history and settings stay in `~/.rigcode` on your machine (`%USERPROFILE%\.rigcode`
on Windows). Each agent talks to its
own service exactly as it does in a terminal. Rig sends nothing else unless you opt in:

- **Usage counts (off until you say yes):** once a day, a random install id, the Rig version, your
  OS and which agents are ready. Never paths, prompts, code or account details. Toggle it in
  **Settings → About**.
- **Crash reports (off until you say yes):** when Rig itself hits an unexpected error, the error
  and where in Rig's code it happened, with home paths, names, emails and keys removed. Never
  prompts, code or files. Toggle it in **Settings → About**.
- **Rig account (optional):** sign-in with Google or GitHub through Clerk, only used so your phone
  can find your computer. Delete it in **Settings → Account**, or see
  [rig.jeetstack.com/delete-account](https://rig.jeetstack.com/delete-account).
- **Local models:** downloaded from Ollama's library, which checks each file's sha256. Prompts go
  to Ollama on your own machine only.
- **Relay (off until you turn it on):** when the phone is away from your Wi‑Fi, its messages go
  through `relay.jeetstack.com` (`apps/relay`). They (chat images included) are end-to-end encrypted with a
  key only your computer and your paired phones have, so the relay can't read or change them.
- **GitHub App (optional):** your GitHub sign-in is traded at `github.jeetstack.com` (`apps/github`)
  for short-lived one-repo tokens. That service stores nothing.

The full policy is at [rig.jeetstack.com/privacy](https://rig.jeetstack.com/privacy), and the
terms for the hosted services (relay, accounts, Rig on the web, GitHub App) are at
[rig.jeetstack.com/terms](https://rig.jeetstack.com/terms).

## Troubleshooting

- **macOS says Rig "can't be opened" or can't be verified.** Rig isn't notarized by Apple yet.
  Open **System Settings → Privacy & Security**, scroll down and click **Open Anyway**, or install
  with Homebrew or the install script above, which skip the prompt.
- **An agent shows "Not signed in" or "Not installed".** Open **Agents** in the sidebar (or the
  setup guide at launch) and click the button next to it; Rig runs the install or sign-in command
  in Terminal. If an npm install fails with "npm not found", install Node.js from
  [nodejs.org](https://nodejs.org) first. If the agent works in Terminal but not in Rig, quit and
  reopen Rig so it picks up your shell's PATH.
- **The phone can't connect.** Check that **Allow phones on Wi‑Fi** is on in **Settings → Mobile**
  on the computer, that both devices are on the same Wi‑Fi, and that no firewall or guest network
  stops devices from reaching each other. Away from home, turn on **Reach this Mac away from
  Wi‑Fi** and keep the computer awake and online. Signing in with the same account on both, or
  scanning a fresh QR code, fixes most pairing problems.
- **Something else.** [Open an issue](https://github.com/github-bishwajeet/rigcode/issues/new/choose)
  with what you did and what you saw.

## Uninstall

1. Quit Rig.
2. **Mac:** move Rig from Applications to the Trash (or run `brew uninstall --cask rig` if you
   used Homebrew). **Windows:** delete the folder you unzipped Rig into. **Android:** uninstall it
   like any other app.
3. To remove your data too, delete the `~/.rigcode` folder (`%USERPROFILE%\.rigcode` on Windows).
   It holds your threads, settings, pairing codes and the Claude binary Rig downloaded. The window's
   own cache is in `~/Library/Application Support/Rig` (`%APPDATA%\Rig` on Windows).
4. If you made a Rig account and want it gone, delete it in **Settings → Account** first, or follow
   [rig.jeetstack.com/delete-account](https://rig.jeetstack.com/delete-account).

The agents you installed (Codex, Gemini CLI and others) are separate programs; uninstall them the
way you installed them.

## Support

- Bugs and ideas: [GitHub issues](https://github.com/github-bishwajeet/rigcode/issues/new/choose),
  or **Settings → About → Report a problem** in the app.
- Email: [bishwajeetk003@gmail.com](mailto:bishwajeetk003@gmail.com).
- Security problems: report them privately as described in [SECURITY.md](SECURITY.md).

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

[MIT](LICENSE). Also see the [privacy policy](https://rig.jeetstack.com/privacy), the
[terms of service](https://rig.jeetstack.com/terms) and
[how to delete your account](https://rig.jeetstack.com/delete-account).

Claude is a trademark of Anthropic. Rig is an independent project and is not affiliated with or
endorsed by Anthropic, OpenAI, Google, Cursor, xAI, Meta, Amazon, Vercel or other agent makers.
