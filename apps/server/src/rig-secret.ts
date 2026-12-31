import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * `rig-secret`: the secrets saved in Rig's vault, for agents. Next to `rig-gh` in Rig's bin
 * folder (on every agent's PATH), and like it, it asks this server with the agent's key
 * (`RIG_AGENT_KEY`, bound to the folder the agent was started in) at `RIG_AGENT_URL`.
 *
 *   rig-secret list                 names and services, never values
 *   rig-secret get NAME             the value, for $(rig-secret get NAME)
 *   rig-secret env                  export lines, for eval "$(rig-secret env)"
 *   rig-secret set NAME [--service S] [--note N]   saves the value read from stdin
 */
const SH = `#!/bin/sh
# rig-secret: secrets saved in Rig, for agents. Values are never printed unless asked for by name.
usage() {
  echo "usage: rig-secret list | get NAME | env | set NAME [--service S] [--note N] (value on stdin)" >&2
  exit 2
}
if [ -z "$RIG_AGENT_URL" ] || [ -z "$RIG_AGENT_KEY" ]; then
  echo "rig-secret: run this from an agent that Rig started." >&2
  exit 1
fi
op="$1"
[ -n "$op" ] || usage
shift
name=""
case "$op" in
  get|set) name="$1"; [ -n "$name" ] || usage; shift ;;
  list|env) ;;
  *) usage ;;
esac
service=""
note=""
while [ $# -gt 0 ]; do
  case "$1" in
    --service) service="$2"; shift 2 ;;
    --service=*) service="\${1#--service=}"; shift ;;
    --note) note="$2"; shift 2 ;;
    --note=*) note="\${1#--note=}"; shift ;;
    *) usage ;;
  esac
done
if [ "$op" = set ]; then
  if [ -t 0 ]; then
    echo "rig-secret: pipe the value in, like: printf %s \\"\\$TOKEN\\" | rig-secret set $name" >&2
    exit 2
  fi
  body=$(curl -sS -m 20 -w '\\n%{http_code}' -X POST "$RIG_AGENT_URL/__rig/secrets" \\
    -H "x-rig-agent-key: $RIG_AGENT_KEY" \\
    --data-urlencode "op=set" --data-urlencode "cwd=$PWD" --data-urlencode "name=$name" \\
    --data-urlencode "service=$service" --data-urlencode "note=$note" --data-urlencode "value@-")
else
  body=$(curl -sS -m 20 -w '\\n%{http_code}' -X POST "$RIG_AGENT_URL/__rig/secrets" \\
    -H "x-rig-agent-key: $RIG_AGENT_KEY" \\
    --data-urlencode "op=$op" --data-urlencode "cwd=$PWD" --data-urlencode "name=$name" </dev/null)
fi
if [ $? -ne 0 ]; then
  echo "rig-secret: couldn't reach Rig (a sandbox may be blocking the network)." >&2
  exit 1
fi
code=$(printf '%s' "$body" | tail -n 1)
out=$(printf '%s' "$body" | sed '$d')
if [ "$code" != 200 ]; then
  echo "rig-secret: \${out:-Rig refused (HTTP $code)}" >&2
  exit 1
fi
if [ "$op" = get ]; then
  printf '%s' "$out"
  [ -t 1 ] && echo
else
  [ -n "$out" ] && printf '%s\\n' "$out"
fi
exit 0
`;

const PS1 = `# rig-secret: secrets saved in Rig, for agents (Windows).
$a = @($args)
function Usage { [Console]::Error.WriteLine("usage: rig-secret list | get NAME | env | set NAME [--service S] [--note N] (value on stdin)"); exit 2 }
if (-not $env:RIG_AGENT_URL -or -not $env:RIG_AGENT_KEY) { [Console]::Error.WriteLine("rig-secret: run this from an agent that Rig started."); exit 1 }
if ($a.Count -lt 1) { Usage }
$op = [string]$a[0]; $i = 1; $name = ""
if ($op -eq "get" -or $op -eq "set") { if ($a.Count -lt 2) { Usage }; $name = [string]$a[1]; $i = 2 }
elseif ($op -ne "list" -and $op -ne "env") { Usage }
$service = ""; $note = ""
while ($i -lt $a.Count) {
  switch ([string]$a[$i]) {
    "--service" { $service = [string]$a[$i + 1]; $i += 2 }
    "--note" { $note = [string]$a[$i + 1]; $i += 2 }
    default { Usage }
  }
}
$body = @{ op = $op; cwd = (Get-Location).Path; name = $name; service = $service; note = $note; shell = "powershell" }
if ($op -eq "set") { $body.value = [Console]::In.ReadToEnd() }
try {
  $r = Invoke-WebRequest -UseBasicParsing -Method Post -Uri ($env:RIG_AGENT_URL + "/__rig/secrets") -Headers @{ "x-rig-agent-key" = $env:RIG_AGENT_KEY } -Body $body
  [Console]::Out.Write($r.Content)
  if ($op -ne "get" -and $r.Content) { [Console]::Out.WriteLine() }
} catch {
  $msg = $_.ErrorDetails.Message
  if (-not $msg) { $msg = $_.Exception.Message }
  [Console]::Error.WriteLine("rig-secret: " + $msg)
  exit 1
}
`;

const CMD = `@echo off\r
rem rig-secret: secrets saved in Rig, for agents (Windows).\r
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0rig-secret.ps1" %*\r
`;

/** Writes `rig-secret` into Rig's bin folder (already on agents' PATH, see installRigGh). */
export function installRigSecret(bin: string) {
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "rig-secret"), SH, { mode: 0o755 });
  writeFileSync(join(bin, "rig-secret.ps1"), PS1);
  writeFileSync(join(bin, "rig-secret.cmd"), CMD);
}
