import type { ProviderId, ProviderStatus } from "@rigcode/contracts";
import { Check, Clipboard, ExternalLink, Eye, EyeOff, RefreshCw } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { openSignIn } from "../lib/agent-sign-in";
import { onInstallProgress, request } from "../lib/connection";
import { desktop } from "../lib/desktop";
import { displayName } from "../lib/providers";
import { set, showToast, useRig } from "../store";
import { confirmAction } from "./confirm";
import { IconButton } from "./IconButton";
import { ProviderIcon } from "./ProviderIcon";

const SETUP_GUIDES: Record<ProviderId, string> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://github.com/openai/codex#quickstart",
  gemini: "https://github.com/google-gemini/gemini-cli#quick-install",
  opencode: "https://opencode.ai/docs",
  cursor: "https://cursor.com/cli",
  pi: "https://pi.dev",
  kiro: "https://kiro.dev/docs/cli/setup/",
  fx: "https://fx.sh/docs/getting-started/installation",
  grok: "https://docs.x.ai/build/overview",
  muse: "https://dev.meta.ai/docs/muse-code",
  agy: "https://antigravity.google/docs/cli/overview",
};

/** Plain note under each agent when there’s no live status detail. */
const AGENT_BLURBS: Record<ProviderId, string> = {
  claude: "Good when the change needs careful thinking",
  cursor: "Fits if you already work in Cursor",
  codex: "OpenAI’s agent for everyday coding",
  gemini: "Google’s agent with room for long context",
  opencode: "Open source so you pick the model",
  pi: "Minimal harness you extend with packages",
  kiro: "AWS’s agent with specs and steering",
  fx: "Vercel Labs’ tiny native coding agent",
  grok: "xAI’s Grok Build coding agent",
  muse: "Meta’s Muse Code via ACP bridge",
  agy: "Google Antigravity’s terminal agent",
};

type AgentKind = "ready" | "attention" | "soon";

function agentKind(p: ProviderStatus): AgentKind {
  if (p.ready) return "ready";
  if (!p.supported) return "soon";
  return "attention";
}

/** Shell one-liners Rig can open in Terminal (install / sign-in). */
function isRunnableFix(fix: string | null | undefined): fix is string {
  if (!fix) return false;
  return /^(npm|npx|bun|pnpm|yarn|brew|curl|xcode-select|claude|codex|gemini|opencode|cursor-agent|pi|muse|agy|kiro-cli|fx|grok|'\/)\b/i.test(
    fix.trim(),
  );
}

/** Install/upgrade commands Rig runs itself with a progress bar. */
function isInAppInstall(fix: string | null | undefined): fix is string {
  if (!fix) return false;
  return (
    /^npm install -g (@openai\/codex|@google\/gemini-cli|opencode-ai)(@latest)?$/.test(
      fix.trim(),
    ) ||
    /^npm install -g @earendil-works\/pi-coding-agent(@latest)?( pi-acp(@latest)?)?$/.test(
      fix.trim(),
    ) ||
    /^npm install -g pi-acp(@latest)?$/.test(fix.trim()) ||
    /^curl https:\/\/cursor\.com\/install -fsS \| bash$/.test(fix.trim()) ||
    /^curl -fsSL https:\/\/cli\.kiro\.dev\/install \| bash$/.test(fix.trim()) ||
    /^curl -fsSL https:\/\/fx\.sh\/setup\.sh \| bash$/.test(fix.trim()) ||
    /^fx upgrade$/.test(fix.trim()) ||
    /^curl -fsSL https:\/\/x\.ai\/cli\/install\.sh \| bash$/.test(fix.trim()) ||
    /^grok update$/.test(fix.trim()) ||
    /^curl -fsSL https:\/\/dev\.meta\.ai\/install\.sh \| sh$/.test(fix.trim()) ||
    /^npm install -g @brokkai\/muse-acp(@latest)?$/.test(fix.trim()) ||
    /^curl -fsSL https:\/\/dev\.meta\.ai\/install\.sh \| sh && npm install -g @brokkai\/muse-acp(@latest)?$/.test(
      fix.trim(),
    ) ||
    /^curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash$/.test(fix.trim()) ||
    /^cursor-agent update$/.test(fix.trim())
  );
}

/** Sign-in CLIs that open a browser; Rig runs them and waits. */
function isInAppSignIn(fix: string | null | undefined): fix is string {
  if (!fix) return false;
  return (
    /^cursor-agent login$/.test(fix.trim()) ||
    /^claude auth login$/.test(fix.trim()) ||
    /^'\/[^']+\/claude' auth login$/.test(fix.trim()) ||
    /^codex login$/.test(fix.trim()) ||
    /^opencode auth login$/.test(fix.trim()) ||
    /^kiro-cli login$/.test(fix.trim()) ||
    /^fx login$/.test(fix.trim()) ||
    /^grok login$/.test(fix.trim())
  );
}

function isInAppSetup(fix: string | null | undefined): fix is string {
  return isInAppInstall(fix) || isInAppSignIn(fix);
}

function actionLabel(p: ProviderStatus): string | null {
  if (!p.supported) return null;
  // Bedrock / API-token agents: open the key dialog, never copy a shell command.
  if (p.tokenUpdate && !p.ready) return "Update key";
  if (!p.installed && (isInAppSetup(p.fix) || isRunnableFix(p.fix))) return "Install";
  if (p.signedIn === false && (isInAppSetup(p.fix) || isRunnableFix(p.fix))) return "Sign in";
  if (!p.ready && isInAppInstall(p.fix)) return "Update";
  if (!p.ready && isRunnableFix(p.fix)) return "Fix";
  return null;
}

/** Manage for any installed supported agent (setup guide, sign out, keys, leftover fixes). */
function needsManage(p: ProviderStatus): boolean {
  return p.supported && p.installed;
}

/** Status-specific detail when it adds more than the generic blurb. */
function statusDetail(p: ProviderStatus): string | null {
  if (!p.detail) return null;
  const d = p.detail.trim().toLowerCase();
  if (d === "not installed" || d === "not installed.") return null;
  if (d === "not signed in" || d === "signed out") return null;
  return p.detail;
}

function agentSubtext(p: ProviderStatus): string {
  const live = statusDetail(p);
  if (live) return live;
  if (!p.supported) return "On this computer but Rig can’t drive it in this version yet";
  if (p.signedIn === false) return "Sign in to use this agent in new threads";
  if (!p.ready && p.installed) return "Finish setup to use this agent in new threads";
  return AGENT_BLURBS[p.id];
}

/**
 * Opens macOS Terminal and auto-runs the allowlisted setup command.
 * Uses the desktop bridge when present; otherwise the local server opens Terminal
 * (so browser `bun run dev` works the same).
 */
async function openInTerminal(
  providerId: ProviderId,
  command: string | null | undefined,
  which: "fix" | "logout" = "fix",
): Promise<boolean> {
  if (desktop?.runInTerminal && command) {
    const ok = await desktop.runInTerminal(command);
    if (ok) {
      showToast("Opened Terminal. Come back here when it finishes.", "info");
      return true;
    }
  }
  try {
    await request({ type: "providers.runInTerminal", providerId, which });
    showToast("Opened Terminal. Come back here when it finishes.", "info");
    return true;
  } catch (err) {
    showToast((err as Error).message);
    return false;
  }
}

/** In-app install/sign-in fallback when Terminal open fails. */
async function runInAppSetup(
  providerId: ProviderId,
  signingIn: boolean,
  name: string,
): Promise<boolean> {
  try {
    await request({ type: "providers.install", providerId });
    showToast(signingIn ? `Signed in to ${name}.` : `${name} is installed.`, "info");
    return true;
  } catch (err) {
    showToast((err as Error).message);
    return false;
  }
}

type InstallUi = { percent: number; line: string; error?: string };

/** Status of every coding agent Rig knows about, with the fix for anything not ready. */
export function AgentsPanel() {
  const providers = useRig((s) => s.providers);
  const focus = useRig((s) => s.agentsFocus);
  const [refreshing, setRefreshing] = useState(false);
  const [highlight, setHighlight] = useState<ProviderId | null>(null);

  // Opened from a failed turn: bring that agent into view and mark it for a moment.
  useEffect(() => {
    if (!focus || providers.length === 0) return;
    set({ agentsFocus: null });
    setHighlight(focus);
    requestAnimationFrame(() =>
      document
        .getElementById(`agent-${focus}`)
        ?.scrollIntoView({ block: "center", behavior: "smooth" }),
    );
  }, [focus, providers.length]);
  useEffect(() => {
    if (!highlight) return;
    const t = window.setTimeout(() => setHighlight(null), 2400);
    return () => window.clearTimeout(t);
  }, [highlight]);

  const groups = useMemo(() => {
    const ready: ProviderStatus[] = [];
    const attention: ProviderStatus[] = [];
    const soon: ProviderStatus[] = [];
    for (const p of providers) {
      const kind = agentKind(p);
      if (kind === "ready") ready.push(p);
      else if (kind === "attention") attention.push(p);
      else soon.push(p);
    }
    return { ready, attention, soon };
  }, [providers]);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await request({ type: "providers.list", refresh: true, recheck: true });
    } catch (err) {
      showToast((err as Error).message);
    }
    setRefreshing(false);
  };

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 py-6 sm:px-6 sm:py-10">
        <div className="mb-10 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-lg font-semibold tracking-tight">Agents</h1>
            <p className="mt-1.5 max-w-sm text-[13px] leading-relaxed text-muted-foreground">
              Coding agents on this computer. Rig uses their own sign-in.
            </p>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={refresh}
            disabled={refreshing || providers.length === 0}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            {refreshing ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
            Check again
          </Button>
        </div>

        {providers.length === 0 ? (
          <div className="flex items-center gap-2 py-12 text-sm text-muted-foreground">
            <Spinner /> Looking for installed agents…
          </div>
        ) : (
          <div className="space-y-8">
            {groups.attention.length > 0 && (
              <AgentSection title="Needs setup">
                {groups.attention.map((p) => (
                  <AgentRow key={p.id} p={p} onDone={refresh} highlight={highlight === p.id} />
                ))}
              </AgentSection>
            )}
            {groups.ready.length > 0 && (
              <AgentSection title="Ready">
                {groups.ready.map((p) => (
                  <AgentRow key={p.id} p={p} onDone={refresh} highlight={highlight === p.id} />
                ))}
              </AgentSection>
            )}
            {groups.soon.length > 0 && (
              <AgentSection title="Coming soon">
                {groups.soon.map((p) => (
                  <AgentRow key={p.id} p={p} />
                ))}
              </AgentSection>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

export function AgentSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-2.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h2>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card/60">{children}</ul>
    </section>
  );
}

export function AgentRow({
  p,
  onDone,
  highlight,
}: {
  p: ProviderStatus;
  onDone?: () => void;
  highlight?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [install, setInstall] = useState<InstallUi | null>(null);
  const [tokenOpen, setTokenOpen] = useState(false);
  const subtext = agentSubtext(p);
  const action = actionLabel(p);
  const manage = needsManage(p);
  const guide = SETUP_GUIDES[p.id];
  const signingIn = action === "Sign in" || isInAppSignIn(p.fix);
  const needsKey = action === "Update key" && Boolean(p.tokenUpdate);

  useEffect(() => {
    const off = onInstallProgress((msg) => {
      if (msg.providerId !== p.id) return;
      if (msg.status === "running") {
        setInstall({
          percent: msg.percent ?? 0,
          line: msg.line ?? (signingIn ? "Signing in…" : "Installing…"),
        });
        return;
      }
      if (msg.status === "done") {
        setInstall({
          percent: 100,
          line: msg.line ?? (signingIn ? "Signed in." : "Installed."),
        });
        return;
      }
      setInstall({
        percent: msg.percent ?? 0,
        line: msg.line ?? "Failed",
        error: msg.error,
      });
    });
    return () => {
      off();
    };
  }, [p.id, signingIn]);

  const run = async () => {
    if (busy) return;
    if (needsKey) {
      setTokenOpen(true);
      return;
    }
    if (!p.fix) return;
    setBusy(true);
    const name = displayName(p, p.id);

    // Open Terminal and auto-run (no copy / paste).
    if (isRunnableFix(p.fix)) {
      const ok = await openInTerminal(p.id, p.fix, "fix");
      setBusy(false);
      if (ok) window.setTimeout(() => onDone?.(), 2500);
      return;
    }

    // Non-shell allowlisted steps: run in-app with progress.
    if (
      action === "Install" ||
      action === "Sign in" ||
      action === "Update" ||
      isInAppSetup(p.fix)
    ) {
      setInstall({
        percent: 2,
        line: signingIn ? "Opening sign-in…" : "Starting…",
      });
      const ok = await runInAppSetup(p.id, signingIn, name);
      setBusy(false);
      window.setTimeout(() => setInstall(null), 1200);
      if (ok) onDone?.();
      return;
    }

    showToast("This step needs a Terminal command Rig can't open automatically.");
    setBusy(false);
  };

  return (
    <li
      id={`agent-${p.id}`}
      className={cn(
        "list-none px-4 py-3.5 transition-colors duration-700",
        highlight && "bg-primary/10",
      )}
    >
      <div className="flex items-center gap-3.5">
        <a
          href={guide}
          target="_blank"
          rel="noreferrer"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 transition-colors hover:bg-muted"
          aria-label={`${displayName(p, p.id)} site`}
        >
          <ProviderIcon id={p.id} size={16} />
        </a>

        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <a
              href={guide}
              target="_blank"
              rel="noreferrer"
              className="truncate text-[13px] font-medium text-foreground underline-offset-2 hover:underline"
            >
              {displayName(p, p.id)}
            </a>
            {p.version && (
              <span className="shrink-0 font-mono text-2xs font-normal text-muted-foreground/50">
                {p.version}
              </span>
            )}
          </div>
          {install ? (
            <div className="mt-1.5 space-y-1.5">
              <Progress value={install.percent} className="h-1" />
              <p
                className={cn(
                  "truncate text-2xs leading-snug",
                  install.error ? "text-destructive" : "text-muted-foreground",
                )}
                title={install.error ?? install.line}
              >
                {install.error ?? install.line}
              </p>
            </div>
          ) : (
            <p className="mt-0.5 text-xs leading-snug text-muted-foreground">{subtext}</p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {action && (p.fix || needsKey) ? (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void run()}>
              {busy ? <Spinner className="size-3.5" /> : null}
              {busy && !needsKey ? (signingIn ? "Signing in…" : "Installing…") : action}
            </Button>
          ) : p.ready ? (
            <StatusPill tone="ready">Ready</StatusPill>
          ) : !p.supported ? (
            <StatusPill tone="soon">Soon</StatusPill>
          ) : p.signedIn !== false ? (
            <StatusPill tone="setup">Needs setup</StatusPill>
          ) : null}
          {manage && (
            <ManageMenu
              p={p}
              onDone={onDone}
              tokenOpen={tokenOpen}
              onTokenOpenChange={setTokenOpen}
            />
          )}
        </div>
      </div>
      {needsKey && !manage && tokenOpen && (
        <UpdateTokenDialog
          p={p}
          onClose={() => setTokenOpen(false)}
          onSaved={() => {
            setTokenOpen(false);
            onDone?.();
          }}
        />
      )}
    </li>
  );
}

function ManageMenu({
  p,
  onDone,
  tokenOpen: tokenOpenProp,
  onTokenOpenChange,
}: {
  p: ProviderStatus;
  onDone?: () => void;
  tokenOpen?: boolean;
  onTokenOpenChange?: (open: boolean) => void;
}) {
  const [tokenOpenLocal, setTokenOpenLocal] = useState(false);
  const tokenOpen = tokenOpenProp ?? tokenOpenLocal;
  const setTokenOpen = onTokenOpenChange ?? setTokenOpenLocal;
  const [revoking, setRevoking] = useState(false);
  const guide = SETUP_GUIDES[p.id];
  const runnable = isRunnableFix(p.fix);
  const proseFix = Boolean(p.fix) && !runnable;
  const token = p.tokenUpdate;
  const logout = p.logout;
  const hasPrimary = Boolean(token || proseFix || runnable);

  const copyFix = async () => {
    if (!p.fix) return;
    try {
      await navigator.clipboard.writeText(p.fix);
      showToast("Copied instructions.");
    } catch {
      showToast("Couldn't copy.");
    }
  };

  const runCommand = async () => {
    if (!p.fix) return;
    const signingIn = p.signedIn === false || isInAppSignIn(p.fix);
    const name = displayName(p, p.id);

    if (isRunnableFix(p.fix)) {
      if (await openInTerminal(p.id, p.fix, "fix")) window.setTimeout(() => onDone?.(), 2500);
      return;
    }
    if (isInAppSetup(p.fix) || signingIn || isInAppInstall(p.fix)) {
      if (await runInAppSetup(p.id, signingIn, name)) onDone?.();
      return;
    }
    showToast("This step needs a Terminal command Rig can't open automatically.");
  };

  // Some agents keep their login where Rig can't check it, so signing in is always on offer.
  const signInAgain = async () => {
    if (await openSignIn(p.id)) window.setTimeout(() => onDone?.(), 2500);
  };

  const revokeKey = async () => {
    if (!token || revoking) return;
    const ok = await confirmAction({
      title: "Revoke key?",
      description: `Removes ${token.envKey} from Claude’s settings. Threads using this agent will stop working until you add a new key.`,
      confirmLabel: "Revoke key",
      destructive: true,
    });
    if (!ok) return;
    setRevoking(true);
    try {
      await request({ type: "providers.revokeToken", providerId: p.id });
      showToast("Key revoked.");
      onDone?.();
    } catch (err) {
      showToast((err as Error).message);
    }
    setRevoking(false);
  };

  const signOut = async () => {
    if (!logout) return;
    const ok = await confirmAction({
      title: `Sign out of ${displayName(p, p.id)}?`,
      description: "Opens Terminal to clear this agent’s saved login on this computer.",
      confirmLabel: "Sign out",
      destructive: true,
    });
    if (!ok) return;
    if (await openInTerminal(p.id, logout, "logout")) window.setTimeout(() => onDone?.(), 2500);
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-foreground">
            Manage
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44 gap-0.5 p-1.5">
          {token && (
            <DropdownMenuItem className="py-2" onSelect={() => setTokenOpen(true)}>
              Update key
            </DropdownMenuItem>
          )}
          {proseFix && !token && (
            <DropdownMenuItem className="py-2" onSelect={() => void copyFix()}>
              Copy instructions
            </DropdownMenuItem>
          )}
          {runnable && (
            <DropdownMenuItem className="py-2" onSelect={() => void runCommand()}>
              {p.signedIn === false ? "Sign in" : "Run fix"}
            </DropdownMenuItem>
          )}
          {p.signIn && !(runnable && p.signedIn === false) && (
            <DropdownMenuItem className="py-2" onSelect={() => void signInAgain()}>
              {p.signedIn === false ? "Sign in" : "Sign in again"}
            </DropdownMenuItem>
          )}
          {guide && (
            <DropdownMenuItem asChild className="py-2">
              <a href={guide} target="_blank" rel="noreferrer">
                Setup guide
                <ExternalLink className="ml-auto size-3.5 opacity-50" />
              </a>
            </DropdownMenuItem>
          )}
          {token && (
            <>
              {(hasPrimary || guide || logout) && <DropdownMenuSeparator className="my-1.5" />}
              <DropdownMenuItem
                variant="destructive"
                disabled={revoking}
                className="py-2"
                onSelect={() => {
                  window.setTimeout(() => void revokeKey(), 0);
                }}
              >
                Revoke key
              </DropdownMenuItem>
            </>
          )}
          {logout && (
            <>
              {(hasPrimary || guide || token) && <DropdownMenuSeparator className="my-1.5" />}
              <DropdownMenuItem
                variant="destructive"
                className="py-2"
                onSelect={() => {
                  window.setTimeout(() => void signOut(), 0);
                }}
              >
                Sign out
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {token && tokenOpen && (
        <UpdateTokenDialog
          p={p}
          onClose={() => setTokenOpen(false)}
          onSaved={() => {
            setTokenOpen(false);
            onDone?.();
          }}
        />
      )}
    </>
  );
}

function UpdateTokenDialog({
  p,
  onClose,
  onSaved,
}: {
  p: ProviderStatus;
  onClose: () => void;
  onSaved: () => void;
}) {
  const meta = p.tokenUpdate;
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [visible, setVisible] = useState(false);
  const [copied, setCopied] = useState(false);
  const [initial, setInitial] = useState("");

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await request<{ token: string | null }>({
          type: "providers.readToken",
          providerId: p.id,
        });
        if (cancelled) return;
        const token = res.token ?? "";
        setValue(token);
        setInitial(token);
      } catch (err) {
        if (!cancelled) showToast((err as Error).message);
      }
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [p.id]);

  if (!meta) return null;

  const dirty = value.trim() !== initial.trim();

  const copy = async () => {
    if (!value) return;
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      showToast("Couldn't copy.");
    }
  };

  const save = async () => {
    const token = value.trim();
    if (!token || busy || !dirty) return;
    setBusy(true);
    try {
      await request({ type: "providers.updateToken", providerId: p.id, token });
      showToast("Key verified and saved.");
      onSaved();
    } catch (err) {
      showToast((err as Error).message);
    }
    setBusy(false);
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Update key</DialogTitle>
          <DialogDescription>
            Stored in Claude’s{" "}
            <span className="font-mono text-foreground/80">~/.claude/settings.json</span> as{" "}
            <span className="font-mono text-foreground/80">{meta.envKey}</span>.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
            <Spinner /> Loading key…
          </div>
        ) : (
          <div className="flex items-center gap-1">
            <Input
              type={visible ? "text" : "password"}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste or edit the key"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void save();
              }}
              className="min-w-0 flex-1 font-mono text-sm"
            />
            <IconButton
              label={visible ? "Hide key" : "Show key"}
              size="icon-sm"
              onClick={() => setVisible((v) => !v)}
            >
              {visible ? <EyeOff /> : <Eye />}
            </IconButton>
            <IconButton
              label={copied ? "Copied" : "Copy key"}
              size="icon-sm"
              disabled={!value}
              onClick={() => void copy()}
            >
              {copied ? <Check /> : <Clipboard />}
            </IconButton>
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!value.trim() || !dirty || busy || loading} onClick={() => void save()}>
            {busy && <Spinner />} {busy ? "Validating…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const STATUS_TONE = {
  ready:
    "text-emerald-700 dark:text-emerald-300 dark:[text-shadow:0_0_10px_rgb(52_211_153/70%),0_0_22px_rgb(52_211_153/35%)]",
  setup:
    "text-orange-700 dark:text-orange-200 dark:[text-shadow:0_0_10px_rgb(251_146_60/65%),0_0_22px_rgb(251_146_60/30%)]",
  soon: "text-zinc-600 dark:text-zinc-300 dark:[text-shadow:0_0_8px_rgb(161_161_170/50%),0_0_16px_rgb(161_161_170/25%)]",
} as const;

export function StatusPill({
  tone,
  children,
}: {
  tone: keyof typeof STATUS_TONE;
  children: ReactNode;
}) {
  return (
    <span className={cn("text-2xs font-medium tracking-wide", STATUS_TONE[tone])}>{children}</span>
  );
}
