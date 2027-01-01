# AGENTS.md

Guidelines for AI coding agents (Claude Code, Codex, Cursor, Gemini, Copilot, OpenCode and others)
and for the people who drive them, when working on Rig. Human contributors should follow them too.
`CLAUDE.md`, `GEMINI.md` and `.github/copilot-instructions.md` point here, so this is the one file
to keep up to date.

Rig is a free, MIT-licensed, local-first desktop app (with a phone companion) for running coding
agents in parallel threads. It is meant to stay free for everyone, forever.

## The rules that matter most

### 1. Never add anything that costs money

Rig must never depend on a paid service, for its users or for its maintainers.

- Do not add paid APIs, paid SaaS SDKs, paid model calls, or any service that needs a credit card,
  a paid plan, or bills by usage. That includes analytics, error tracking, crash reporting, email,
  push, search, storage, databases, CDNs, auth, AI, translation and maps.
- Rig never pays for, resells or proxies model usage. Each agent runs with the user's own login or
  key, exactly as it would in a terminal. Do not add a Rig-owned API key for any model provider.
- Prefer doing the work locally, on the user's machine, with no service at all.
- The few hosted pieces Rig has run on free plans: GitHub (code, releases and the update feed),
  two Cloudflare Workers on the free plan (`apps/relay`, `apps/github`), and Clerk's free plan for the optional
  account. Keep it that way. A change that would push any of them past its free limits (more
  requests, storage or users than the plan allows) needs the maintainer's approval first, in an
  issue.
- Adding any new hosted service, even a free one, needs the maintainer's approval in an issue
  first. Free plans change; every dependency on one is a risk.
- New dependencies must be free and open source under a license compatible with MIT (MIT, ISC,
  BSD, Apache-2.0, 0BSD, Unlicense). No GPL, AGPL, SSPL, BUSL or "source available" packages.
  One exception, by the maintainer's decision: the Google Play build of the phone app uses
  Google's Play in-app update library (Play Core terms, not open source), since nothing else can
  talk to Play's update service. It stays in `apps/mobile/modules/rig-play-update`, and the build
  keeps it out of the GitHub APK (`scripts/build-android.mjs` checks).
  Keep dependencies few: check whether the standard library or existing code already does it.
- Tests must never spend money. Use the fake agent (`RIG_PROVIDER=fake`) and local stand-ins
  (`RIG_SLACK_API`, `RIG_LINEAR_API` and similar) instead of real accounts.

### 2. Never touch other apps or services while working on Rig

Your job is the Rig code in this repository. Everything else on the machine belongs to the user.

- Do not stop, kill, restart, update, uninstall or reconfigure other apps or services: an installed
  copy of Rig (for example `/Applications/Rig.app`), other dev servers, editors, databases, Docker
  containers, Ollama, VPNs, or system services.
- Only stop processes you started yourself, by their PID or the port you gave them. Never use
  broad matches like `pkill -f node`, `pkill -f Rig` or `killall`, which can kill the user's own
  apps.
- Never use the user's real Rig data. Run test servers with a fresh temporary `RIG_DATA_DIR`
  (see `.claude/skills/run-rig-locally/SKILL.md`), and delete it when you are done. Never read,
  copy or write `~/.rigcode` itself, including pairing codes, tokens and the database.
- Do not change global or user-level config: `~/.gitconfig` and `git config --global`, shell
  profiles, `~/.claude`, `~/.codex`, `~/.gemini`, `~/.cursor`, `~/.config/opencode`, `gh auth`,
  `npm` or `bun` global settings, SSH keys, keychains or system settings.
- Do not install or upgrade global tools (`npm i -g`, `brew install`, `bun add -g`) unless the user
  asks. Project dependencies go through `bun install` in this repo only.
- Do not write to outside services while developing: no posting to Slack, creating or closing
  GitHub issues or pull requests, merging, pushing, publishing releases, deploying the relay or
  website, or changing repository settings, unless the user asked for exactly that.
- Stay inside this repository's folder. Temporary files go in a fresh folder under the system temp
  directory and are removed afterwards.
- A packaged test copy of Rig must not be able to replace the installed app: create
  `no-move-prompt` in its data folder and give it its own `--user-data-dir`.

### 3. Keep the user's data on their machine

- Threads, history, settings and tokens live in `~/.rigcode` and never leave the computer unless
  the user turns a feature on (the anonymous daily usage count, the Rig account, the encrypted
  relay, cloud sync to their own GitHub repo).
- Do not add telemetry, tracking, third-party analytics, ads or remote config. Do not widen what
  the usage count sends.
- Send a token only to the service it belongs to (a Slack token only to Slack, and so on). Store
  secrets with file mode `600`. Never log them, never put them in error messages, URLs or test
  snapshots.
- Never commit secrets: `.env` files, keys, tokens, `pairing.json`, screenshots of settings pages.
  Only `.env.example` with placeholder values is tracked.

### 4. Keep it safe by default

- The server listens on `127.0.0.1`. Anything reachable from the network must require the pairing
  code or a Rig account sign-in.
- Every command from the UI is validated with its Zod schema in `packages/contracts`. Add the
  schema with the command; bound every string and array.
- "Ask first" stays the default approval mode. Do not add ways for an agent to run commands or
  edit files without the approval flow.
- Shell out with argument arrays (`execFile`), never by building shell strings from user input.

## Project map

| Path                        | What it is                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `apps/server`               | Node server: agents, threads, git, integrations. Hono + WebSocket, SQLite.                              |
| `apps/server/src/providers` | One adapter per agent; all must pass `test/contract.test.ts`.                                           |
| `apps/web`                  | React 19 + Vite + Tailwind 4 UI, also used inside the desktop and phone apps.                           |
| `apps/desktop`              | Electron shell that runs the server and shows the UI.                                                   |
| `apps/mobile`               | Expo shell that shows `apps/web` in a WebView.                                                          |
| `apps/relay`                | Cloudflare Worker (free plan) that relays end-to-end encrypted phone traffic.                           |
| `apps/github`               | Cloudflare Worker (free plan) holding the rig-code GitHub App key; trades sign-ins for one-repo tokens. |
| `packages/contracts`        | Shared Zod schemas and types for every command and event.                                               |
| `site`                      | Website at rig.jeetstack.com (a static Worker). rigcode.pages.dev only redirects there. No build.       |
| `scripts`                   | Release and setup scripts (maintainer use).                                                             |
| `docs`                      | Extra docs (keyboard shortcuts, release notes).                                                         |

## Working on the code

Requirements: Node 24 (`nvm use`), Bun 1.3+. Bun installs packages and runs scripts; the server
always runs on Node.

```sh
bun install
bun dev                 # server + UI with hot reload at http://127.0.0.1:5173
bun run lint            # Biome
bun run typecheck       # TypeScript, every package
bun run test            # Vitest, with the fake agent (no tokens spent)
```

Run all three checks before you say a change is done, and report failures honestly with their
output. CI runs the same checks on every pull request.

Conventions:

- TypeScript strict everywhere. No `any` without a comment saying why.
- Biome formats and lints (`bun run format`). Line width 100.
- A new command or event: add its schema and type to `packages/contracts`, handle it in
  `apps/server/src/orchestrator.ts`, then call it from the UI with `request()`.
- Server code that talks to an outside API takes an overridable base URL (an env var like
  `RIG_SLACK_API`) so tests can use a local fake.
- Add or update tests in `apps/server/test` for server changes. Tests must not need network
  access, real accounts or installed agents.
- Comments explain why, in plain full sentences. UI text is short, plain and specific: say what
  happened and what to do next.
- Keep changes focused. Don't reformat or refactor unrelated code in the same change.
- Don't bump versions, edit release scripts or publish anything unless you're asked to release.
- Releases are built and published by `.github/workflows/release.yml` when a `vX.Y.Z` tag is
  pushed. Bump the version in every `package.json`, `apps/mobile/app.json` (and its
  `versionCode`) and `apps/server/src/config.ts`, write the notes in `docs/releases/X.Y.Z.md`,
  commit, then push `main` and the tag.
- Pick the version by what changed since the last tag (check the newest tag first; others may
  have released since): any new feature or change in behaviour bumps the minor version and resets
  the patch (1.2.3 → 1.3.0); a release with only fixes bumps the patch (1.3.0 → 1.3.1). A major
  version (2.0.0) only when a release breaks existing setups or saved data, and only with the
  owner's say. Never number past the series by hand (no 1.2.100). The Android `versionCode` is a
  plain counter: add 1 every release.
- The Skills page lists only reviewed skills (`apps/server/src/skills/sources.json`). To add one or
  move one to a newer upstream commit, read every file at that commit first, then run
  `node scripts/skills-pin.mjs` to record its file fingerprints in `catalog.ts`. Never edit
  `catalog.ts` by hand, and never point a skill at a branch instead of a commit.
- The website in `site` is plain HTML, CSS and a little JavaScript: no frameworks, no trackers,
  no third-party scripts or fonts. Downloads use GitHub's `releases/latest` links, so it doesn't
  need a redeploy per release. Deploy (`bun run site:deploy`) only when asked.

## Pull requests

- One topic per pull request, against `main`. Describe what changed, why, and how you tested it.
- `main` is protected: pull requests need a passing CI run and a maintainer's review.
- AI-assisted pull requests are welcome. The person opening it is responsible for every line: read
  the diff, run the checks, and say which agent helped.
- Fill in the checklist in the pull request template, including the "no paid services" and "no
  other apps touched" items.
