/**
 * Files that make a codespace into Rig's cloud computer. The dev container file lives on the
 * `computer` branch of the user's private rig-cloud repo (GitHub only runs startup commands from a
 * repo); the start script and config are copied into /workspaces/.rig, which survives stops.
 */

/** Where Rig keeps everything inside the codespace. /tmp and $HOME edits don't survive a rebuild. */
export const CLOUD_HOME = "/workspaces/.rig";

/** Release that ships rig-server.mjs (scripts/release.mjs). */
export const RELEASES = "https://github.com/github-bishwajeet/rigcode/releases/download";

export function devcontainerJson(): string {
  return `${JSON.stringify(
    {
      name: "Rig cloud computer",
      // Small (the universal image is too big to add a feature to on a 32 GB codespace), with
      // the Node Rig wants. Agents can add tools with sudo apt-get.
      image: "mcr.microsoft.com/devcontainers/javascript-node:24",
      // The feature's entrypoint starts Rig whenever the container starts, wakes included.
      // (A postStartCommand can't: whatever it leaves running is stopped when it returns.)
      // sshd: Rig on the computer copies the config and start script in over gh codespace ssh.
      features: { "ghcr.io/devcontainers/features/sshd:1": {}, "./rig": {} },
      hostRequirements: { cpus: 2 },
    },
    null,
    2,
  )}\n`;
}

/** A local dev container feature whose entrypoint runs at every container start. */
export function featureJson(): string {
  return `${JSON.stringify(
    {
      id: "rig",
      version: "1.0.0",
      name: "Rig cloud computer",
      description: "Starts Rig's server when the codespace starts.",
      entrypoint: "/usr/local/share/rig-init.sh",
    },
    null,
    2,
  )}\n`;
}

export function featureInstall(): string {
  return `#!/bin/sh
set -e
cat > /usr/local/share/rig-init.sh <<'EOF'
${rigInit()}EOF
chmod 755 /usr/local/share/rig-init.sh
`;
}

/** Container entrypoint: starts Rig in the background as the codespace user, then goes on. */
function rigInit(): string {
  return `#!/bin/sh
# Rig cloud computer: start Rig's server, then whatever the container runs.
(
  f=${CLOUD_HOME}/start.sh
  # Right after the codespace is made, Rig on the computer is still copying start.sh in.
  i=0
  while [ ! -x "$f" ] && [ $i -lt 120 ]; do sleep 5; i=$((i + 1)); done
  if [ -x "$f" ]; then
    # The image's own user (uid 1000: "node" here, "codespace" in GitHub's default image).
    u=$(getent passwd 1000 | cut -d: -f1)
    if [ "$(id -u)" = 0 ] && [ -n "$u" ]; then
      su "$u" -s /bin/bash -c "$f"
    else
      "$f"
    fi
  fi
) >/dev/null 2>&1 &
exec "$@"
`;
}

export const CLOUD_README = `# Rig cloud computer

Rig keeps this private repo for its cloud computer, a GitHub Codespace that stands in for your
computer while it's off, so your phone keeps working. The \`computer\` branch starts Rig in the
codespace; the other branches hold encrypted sign-ins, snapshots of your work in progress, and the
cloud's work on its way back. Removing the cloud computer in Rig's settings deletes them.
`;

/** Runs on every start of the codespace. Idempotent: installs what's missing, then runs Rig. */
export function startSh(): string {
  return `#!/usr/bin/env bash
# Rig cloud computer: starts Rig's server in this codespace. Written by Rig; runs on every start.
R=${CLOUD_HOME}
# Started from the container's entrypoint the environment may be bare.
export HOME=$(getent passwd "$(id -u)" | cut -d: -f6)
export PATH="/usr/local/bin:$HOME/nvm/current/bin:/usr/local/share/nvm/current/bin:/usr/bin:/bin:$PATH"
mkdir -p "$R/server" "$R/data" "$R/npm"
exec >>"$R/start.log" 2>&1
echo "== $(date -u +%FT%TZ) start"
# Only one copy at a time.
exec 9>"$R/start.lock"
flock -n 9 || { echo "already running"; exit 0; }

cfg() { node -e "const c=require('$R/config.json'); process.stdout.write(String(c['$1'] ?? ''))"; }
VER=$(cfg rigVersion)
BUNDLE="$R/server/rig-server-$VER.mjs"
if [ ! -s "$BUNDLE" ]; then
  curl -fsSL --retry 3 -o "$BUNDLE.tmp" "${RELEASES}/v$VER/rig-server.mjs" && mv "$BUNDLE.tmp" "$BUNDLE"
fi
[ -s "$BUNDLE" ] || BUNDLE=$(ls -t "$R"/server/rig-server-*.mjs 2>/dev/null | head -1)
[ -n "$BUNDLE" ] || { echo "no Rig server to run"; exit 1; }

# Terminals (sign-in flows run in one).
if [ ! -d "$R/server/node_modules/node-pty" ]; then
  (cd "$R/server" && npm install --no-audit --no-fund --loglevel=error node-pty@1.1.0) || echo "node-pty failed: no terminals"
fi

# Agent CLIs, kept under /workspaces so they survive. Every agent Rig supports, so a thread can
# carry on here whichever one it uses.
export NPM_CONFIG_PREFIX="$R/npm"
export PATH="$R/npm/bin:$HOME/.local/bin:$PATH"
for p in @anthropic-ai/claude-code @openai/codex @google/gemini-cli opencode-ai @earendil-works/pi-coding-agent pi-acp @brokkai/muse-acp; do
  [ -d "$R/npm/lib/node_modules/$p" ] || npm install -g --no-audit --no-fund --loglevel=error "$p" || echo "couldn't install $p"
done
# Agents with their own installer: once (a marker per agent), each allowed to fail on its own.
mkdir -p "$R/installed"
inst() {
  [ -f "$R/installed/$1" ] && return
  if sh -c "$2" >>"$R/install.log" 2>&1; then touch "$R/installed/$1"; else echo "couldn't install $1"; fi
}
inst cursor "curl https://cursor.com/install -fsS | bash"
inst kiro "curl -fsSL https://cli.kiro.dev/install | bash"
inst grok "curl -fsSL https://x.ai/cli/install.sh | bash"
inst fx "curl -fsSL https://fx.sh/setup.sh | bash"
inst muse "curl -fsSL https://dev.meta.ai/install.sh | bash"
inst agy "curl -fsSL https://antigravity.google/cli/install.sh | bash"
# Agents' logins, memory and settings live in $HOME; keep them under /workspaces across rebuilds.
for d in .claude .codex .gemini .cursor .config .pi .grok .fx .local/share/opencode .local/share/kiro-cli; do
  mkdir -p "$R/home/$d" "$(dirname "$HOME/$d")"
  if [ ! -L "$HOME/$d" ]; then
    [ -d "$HOME/$d" ] && cp -an "$HOME/$d/." "$R/home/$d/" 2>/dev/null
    rm -rf "$HOME/$d"
    ln -s "$R/home/$d" "$HOME/$d"
  fi
done
[ -f "$R/home/.claude.json" ] && [ ! -L "$HOME/.claude.json" ] && rm -f "$HOME/.claude.json"
[ -L "$HOME/.claude.json" ] || { touch "$R/home/.claude.json"; ln -sf "$R/home/.claude.json" "$HOME/.claude.json"; }

CLAUDE=$(command -v claude || true)
[ -n "$CLAUDE" ] && export RIG_CLAUDE_BIN=$(readlink -f "$CLAUDE")
export RIG_DATA_DIR="$R/data" RIG_CLOUD=1 RIG_CLOUD_CONFIG="$R/config.json"
# Extra settings for Rig itself (RIG_PROVIDER=fake for tests, …).
[ -f "$R/env" ] && { set -a; . "$R/env"; set +a; }
cd "$R/server"
while true; do
  echo "== $(date -u +%FT%TZ) rig $BUNDLE"
  node "$BUNDLE"
  code=$?
  echo "rig exited $code"
  # 75: restart into a newer version the computer asked for.
  if [ "$code" = 75 ]; then
    VER=$(cfg rigVersion)
    NEW="$R/server/rig-server-$VER.mjs"
    [ -s "$NEW" ] || { curl -fsSL --retry 3 -o "$NEW.tmp" "${RELEASES}/v$VER/rig-server.mjs" && mv "$NEW.tmp" "$NEW"; }
    [ -s "$NEW" ] && BUNDLE="$NEW"
    continue
  fi
  sleep 5
done
`;
}

/** Where the projects are checked out in the cloud computer. */
export const PROJECTS_DIR = "/workspaces/projects";

/** What the agents read first in the cloud: where they are and where the computer's notes are. */
export function agentNote(computerName: string): string {
  return `# You're in Rig's cloud computer

The user's own computer (${computerName}) is off or away, so you're running in a GitHub Codespace that
stands in for it. The project folders under ${PROJECTS_DIR} have the user's work in progress from
that computer, including uncommitted changes.

- ${CLOUD_HOME}/computer.md describes the user's computer: its OS, installed tools and versions,
  projects and folder layout. Read it when a question depends on the user's machine, and say that
  you're answering from that snapshot, not the machine itself.
- Anything you change here is brought back to the user's computer when it's online again.
- You can't open apps or files that only exist on the user's computer.
- Missing a tool the project needs? Install it (sudo apt-get install …, npm, pip). Note what you
  installed, since the user's computer may differ.
`;
}
