import type { ProviderStatus, SystemCheck } from "@rigcode/contracts";
import { CheckCircle2, GitBranch } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { request } from "../../lib/connection";
import { desktop } from "../../lib/desktop";
import { showToast, useRig } from "../../store";
import { AgentRow, AgentSection, StatusPill } from "../AgentsPanel";
import { Modal, usePoll } from "./Modal";

const GIT_GUIDE = "https://git-scm.com/downloads/mac";
const DISMISSED = "rig.setupDismissed";

/** Whether Rig has what it needs to start a thread: one agent that's installed and signed in. */
export const hasReadyAgent = (providers: ProviderStatus[]) =>
  providers.some((p) => p.supported && p.ready);

/**
 * Opens at launch when no agent is ready or Git is missing. Re-checks every few seconds, and
 * whenever Rig regains focus, so finishing a step in Terminal turns its row green by itself.
 */
export function SetupGuide() {
  const providers = useRig((s) => s.providers);
  const [git, setGit] = useState<SystemCheck | null>(null);
  const [closed, setClosed] = useState(() => sessionStorage.getItem(DISMISSED) === "1");
  // Decided once, from the first complete check, so the guide doesn't pop up mid-session.
  const [needed, setNeeded] = useState<boolean | null>(null);

  const agentReady = hasReadyAgent(providers);
  const allGood = agentReady && git?.ok === true;
  const open = !closed && needed === true;

  usePoll(
    async () => {
      const [checks] = await Promise.all([
        request<SystemCheck[]>({ type: "system.check" }),
        // The first pass reuses the detection the server ran at startup.
        needed === null ? Promise.resolve() : request({ type: "providers.list", refresh: true }),
      ]);
      const g = checks.find((c) => c.id === "git") ?? null;
      setGit(g);
      if (needed === null && useRig.getState().providers.length > 0)
        setNeeded(!(hasReadyAgent(useRig.getState().providers) && g?.ok));
    },
    needed === null ? 1500 : 4000,
    !closed && needed !== false && !allGood,
  );

  if (!open) return null;

  const close = () => {
    sessionStorage.setItem(DISMISSED, "1");
    setClosed(true);
  };
  const agents = providers
    .filter((p) => p.supported)
    .sort((a, b) => Number(b.ready) - Number(a.ready));
  const refresh = () => void request({ type: "providers.list", refresh: true }).catch(() => {});

  return (
    <Modal
      title="Set up Rig"
      onClose={agentReady ? close : undefined}
      footer={
        <>
          <p className="flex min-w-0 flex-1 items-center gap-2 text-xs text-muted-foreground">
            {allGood ? (
              <>
                <CheckCircle2 size={15} className="shrink-0 text-emerald-400" /> Everything's ready.
              </>
            ) : agentReady ? (
              <>
                <CheckCircle2 size={15} className="shrink-0 text-emerald-400" /> Enough to start.
                Git is still missing, so diffs won't show.
              </>
            ) : (
              <>
                <Spinner className="shrink-0" /> Checking again every few seconds…
              </>
            )}
          </p>
          {!agentReady && (
            <Button variant="ghost" onClick={close}>
              Skip for now
            </Button>
          )}
          <Button disabled={!agentReady} onClick={close}>
            Continue
          </Button>
        </>
      }
    >
      <div className="p-6">
        <img src={`${import.meta.env.BASE_URL}icon.svg`} alt="" className="mb-3 size-10" />
        <h2 className="text-lg font-semibold">Set up Rig</h2>
        <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">
          Rig drives the coding agents on this computer with their own sign-in. You need one agent
          that's installed and signed in, and Git for diffs. Finish a step and this page notices by
          itself.
        </p>

        <div className="mt-6 space-y-6">
          <AgentSection title="Coding agent, at least one">
            {agents.map((p) => (
              <AgentRow key={p.id} p={p} onDone={refresh} />
            ))}
          </AgentSection>
          {!agentReady && (
            <p className="-mt-4 text-xs text-muted-foreground">
              No paid plan? OpenCode needs no account for its free models. After setup, Local models
              in the sidebar can also download open models that run on this computer for free.
            </p>
          )}
          {agents.some((p) => !p.ready && p.fix?.startsWith("npm ")) && (
            <p className="-mt-4 text-xs text-muted-foreground">
              The npm installs need Node.js. If one fails with “npm not found”, install Node from
              nodejs.org first.
            </p>
          )}
          <AgentSection title="Git, for diffs">
            <GitRow git={git} />
          </AgentSection>
        </div>
      </div>
    </Modal>
  );
}

function GitRow({ git }: { git: SystemCheck | null }) {
  const [busy, setBusy] = useState(false);
  const fix = git && !git.ok ? git.fix : null;
  const install = async () => {
    if (!fix) return;
    setBusy(true);
    const ok = desktop?.runInTerminal ? await desktop.runInTerminal(fix) : false;
    if (ok) showToast("Opened Terminal — come back when it finishes.", "info");
    else window.open(GIT_GUIDE, "_blank", "noreferrer");
    setBusy(false);
  };
  return (
    <li className="list-none px-4 py-3.5">
      <div className="flex items-center gap-3.5">
        <a
          href={GIT_GUIDE}
          target="_blank"
          rel="noreferrer"
          className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60 transition-colors hover:bg-muted"
          aria-label="Git site"
        >
          <GitBranch className="size-4" />
        </a>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium text-foreground">Git</div>
          <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
            {!git
              ? "Checking…"
              : git.ok
                ? (git.detail ?? "Installed")
                : git.fix === "xcode-select --install"
                  ? "macOS installs it with Apple's Command Line Tools"
                  : (git.detail ?? "Not installed")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!git ? (
            <Spinner className="size-3.5 text-muted-foreground" />
          ) : git.ok ? (
            <StatusPill tone="ready">Ready</StatusPill>
          ) : (
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void install()}>
              {busy ? <Spinner className="size-3.5" /> : null}
              Install
            </Button>
          )}
        </div>
      </div>
    </li>
  );
}
