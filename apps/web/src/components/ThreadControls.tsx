import type { ApprovalMode, ModelOption, Thread, ThreadEvent } from "@rigcode/contracts";
import {
  APPROVAL_MODE_HINTS,
  APPROVAL_MODE_LABELS,
  APPROVAL_MODES_CURSOR_CLI,
  APPROVAL_MODES_PER_TOOL,
  modeAutoApprovesAll,
} from "@rigcode/contracts";
import {
  Boxes,
  Check,
  ChevronDown,
  Download,
  GitBranch,
  Shield,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { run } from "../lib/connection";
import { mobile } from "../lib/native";
import { displayName, rememberProvider } from "../lib/providers";
import { selectThread, set, useRig } from "../store";
import { ProviderIcon } from "./ProviderIcon";

/** Turns ids like `us.anthropic.claude-opus-5-5` or `opus` into `Opus 5.5` / `Opus`. */
export function formatModelLabel(id: string): string {
  const raw = id.trim();
  if (!raw) return raw;
  // Bedrock / regional: us.anthropic.claude-opus-5-5, anthropic.claude-sonnet-4-5-v1:0
  const stripped = raw
    .replace(/^[a-z]{2}(?:-[a-z0-9]+)?\.anthropic\./i, "")
    .replace(/^anthropic\./i, "")
    .replace(/-v\d+(?::\d+)?$/i, "");
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)(?:[.-](\d+))?/i.exec(stripped);
  if (claude) {
    const family = claude[1]!.charAt(0).toUpperCase() + claude[1]!.slice(1).toLowerCase();
    const version = claude[3] ? `${claude[2]}.${claude[3]}` : claude[2]!;
    return `${family} ${version}`;
  }
  if (/^(opus|sonnet|haiku)$/i.test(stripped))
    return stripped.charAt(0).toUpperCase() + stripped.slice(1).toLowerCase();
  return raw;
}

/** Last model the agent reported for this thread (from session.init). */
function reportedModel(events: ThreadEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "session.init" && e.model) return e.model;
  }
  return null;
}

const CLAUDE_FALLBACK_MODELS: ModelOption[] = [
  { id: "opus", label: "Opus" },
  { id: "sonnet", label: "Sonnet" },
  { id: "haiku", label: "Haiku" },
];

/** Wraps a control in a tooltip. Disabled buttons need a span around them for it to show. */
export function Hint({ text, children }: { text: string; children: React.ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="max-w-72">{text}</TooltipContent>
    </Tooltip>
  );
}

/** Ghost control style used in the composer footer, like T3 Code. */
export const composerControl =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1 rounded-md border border-transparent bg-transparent px-1.5 text-xs font-normal leading-none text-muted-foreground shadow-none hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-60 sm:h-6 dark:bg-transparent dark:hover:bg-accent [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:translate-y-px";

/** Opt-in isolated Git worktree, only before the first message; afterwards shows the branch. */
export function WorktreeToggle({ thread }: { thread: Thread }) {
  const [busy, setBusy] = useState(false);
  const canChange = thread.lastSeq === 0 && thread.status !== "running";
  const toggle = async (enabled: boolean) => {
    setBusy(true);
    await run({ type: "thread.setWorktree", threadId: thread.id, enabled });
    setBusy(false);
  };
  if (thread.worktree) {
    const where = `Works in its own checkout: ${thread.worktree.path}${thread.worktree.baseBranch ? ` (from ${thread.worktree.baseBranch})` : ""}`;
    return (
      <Hint text={canChange ? `${where}. Click to work in the project folder instead.` : where}>
        <span>
          <Button
            variant="ghost"
            size="sm"
            disabled={!canChange || busy}
            onClick={() => void toggle(false)}
            className={cn(composerControl, "max-w-52 font-mono text-violet-300/90")}
          >
            {busy ? <Spinner className="size-3.5" /> : <GitBranch className="size-3.5" />}
            <span className="truncate">{thread.worktree.branch}</span>
          </Button>
        </span>
      </Hint>
    );
  }
  if (!canChange) return null;
  return (
    <Hint text="Give this thread its own Git worktree and branch, so its changes don't touch your project folder or other threads">
      <Button
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={() => void toggle(true)}
        className={cn(composerControl, "border border-dashed border-border/60")}
      >
        {busy ? <Spinner className="size-3.5" /> : <GitBranch className="size-3.5" />} Worktree
      </Button>
    </Hint>
  );
}

/**
 * One control for agent + model (T3-style): icon + real model name/version
 * in the trigger. Agent is switchable only before the first message; model while idle.
 * `variant="hero"` is the larger empty-thread picker in the center of the pane.
 */
export function AgentModelPicker({
  thread,
  events = [],
  variant = "composer",
}: {
  thread: Thread;
  events?: ThreadEvent[];
  variant?: "composer" | "hero";
}) {
  const providers = useRig((s) => s.providers);
  const status = providers.find((p) => p.id === thread.provider);
  const running = thread.status === "running";
  const canSwitchAgent = thread.lastSeq === 0 && !running;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const hero = variant === "hero";

  const reported = useMemo(() => reportedModel(events), [events]);
  const models = useMemo(() => {
    // Local models get their own group below.
    const listed = (status?.models ?? []).filter((m) => !isLocalModel(m.id));
    if (listed.length) return listed;
    // Detection can fail (bad cloud creds) and wipe the catalog; keep Claude pickable.
    if (thread.provider === "claude") return CLAUDE_FALLBACK_MODELS;
    return listed;
  }, [status?.models, thread.provider]);

  // Installed Ollama models, which run through OpenCode.
  const opencode = providers.find((p) => p.id === "opencode");
  const localModels = (opencode?.models ?? []).filter((m) => isLocalModel(m.id));
  const local = thread.provider === "opencode" && isLocalModel(thread.model);

  const agentName = local ? "Local" : displayName(status, thread.provider);
  const activeId = thread.model ?? reported;
  const catalogHit = models.find((m) => m.id === thread.model || m.id === activeId);
  // Prefer a versioned session id (Opus 4.5) over a bare alias / "Default model".
  const localHit = local ? localModels.find((m) => m.id === thread.model) : undefined;
  const modelLabel = local
    ? localLabel(localHit?.label ?? "", thread.model ?? "")
    : activeId
      ? formatModelLabel(activeId) !== activeId
        ? formatModelLabel(activeId)
        : (catalogHit?.label ?? formatModelLabel(activeId))
      : null;

  const typed = query.trim();
  const custom = typed && !models.some((m) => m.id === typed);
  const agentOptions = providers.filter((p) => p.supported);
  const autoLabel = reported ? formatModelLabel(reported) : null;

  const chooseModel = (model: string | null) => {
    setOpen(false);
    setQuery("");
    if (model !== thread.model) void run({ type: "thread.setModel", threadId: thread.id, model });
  };

  /** Picks a local model: switches this thread to OpenCode first, or hands off mid-thread. */
  const chooseLocal = async (model: string) => {
    setQuery("");
    setOpen(false);
    if (thread.provider === "opencode") {
      if (model !== thread.model) void run({ type: "thread.setModel", threadId: thread.id, model });
      return;
    }
    if (canSwitchAgent) {
      const t = await run<Thread>({
        type: "thread.setProvider",
        threadId: thread.id,
        provider: "opencode",
      });
      if (!t) return;
      rememberProvider("opencode");
      void run({ type: "thread.setModel", threadId: thread.id, model });
      return;
    }
    const result = await run<{ threadId: string }>({
      type: "thread.handoff",
      threadId: thread.id,
      toProvider: "opencode",
    });
    if (result?.threadId) {
      rememberProvider("opencode");
      await run({ type: "thread.setModel", threadId: result.threadId, model });
      selectThread(result.threadId);
    }
  };

  const chooseAgent = async (provider: Thread["provider"]) => {
    setQuery("");
    setOpen(false);
    if (provider === thread.provider) return;
    if (canSwitchAgent) {
      const t = await run<Thread>({ type: "thread.setProvider", threadId: thread.id, provider });
      if (t) rememberProvider(provider);
      return;
    }
    // Mid-thread: hand off to a new thread on the other provider (Wave 2).
    const result = await run<{ threadId: string }>({
      type: "thread.handoff",
      threadId: thread.id,
      toProvider: provider,
    });
    if (result?.threadId) {
      rememberProvider(provider);
      selectThread(result.threadId);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={running}
          aria-label="Agent and model"
          title={[agentName, modelLabel].filter(Boolean).join(" · ")}
          className={cn(
            "cursor-pointer outline-none",
            hero
              ? "inline-flex h-10 max-w-[min(20rem,85vw)] items-center gap-2 rounded-xl border border-border/70 bg-card/80 px-3.5 text-sm font-medium text-foreground shadow-sm transition-colors hover:bg-accent/60"
              : cn(composerControl, "min-w-0 shrink max-w-[min(16rem,55vw)]"),
          )}
        >
          {local ? (
            <Boxes className={cn("shrink-0", hero ? "size-[18px]" : "size-3.5")} />
          ) : (
            <ProviderIcon id={thread.provider} size={hero ? 18 : 14} />
          )}
          {/* On a phone the icon names the agent; the model is what changes. */}
          <span className={cn("truncate", !hero && modelLabel && "max-sm:hidden")}>
            {agentName}
          </span>
          {modelLabel && (
            <span
              className={cn(
                "truncate",
                hero ? "text-muted-foreground" : "text-muted-foreground/80",
              )}
            >
              {modelLabel}
            </span>
          )}
          <ChevronDown className={cn("opacity-60", hero ? "size-3.5" : "size-3")} />
        </button>
      </PopoverTrigger>
      <PopoverContent align={hero ? "center" : "end"} className="w-72 p-0">
        <Command>
          <CommandInput
            placeholder="Search agent or model"
            value={query}
            onValueChange={setQuery}
          />
          <CommandList>
            <CommandEmpty>No matches.</CommandEmpty>
            <CommandGroup heading="Agents">
              {(agentOptions.length ? agentOptions : status ? [status] : []).map((p) => (
                <CommandItem
                  key={p.id}
                  value={`agent ${displayName(p, p.id)} ${p.id}`}
                  disabled={!p.ready && p.id !== thread.provider}
                  onSelect={() => {
                    if (p.id === thread.provider) return;
                    if (!canSwitchAgent && !p.ready) return;
                    void chooseAgent(p.id);
                  }}
                >
                  <ProviderIcon id={p.id} size={14} />
                  <span className="truncate">{displayName(p, p.id)}</span>
                  {!p.ready && <span className="text-xs text-muted-foreground">needs setup</span>}
                  {!canSwitchAgent && p.id !== thread.provider && p.ready && (
                    <span className="text-xs text-muted-foreground">handoff</span>
                  )}
                  {thread.provider === p.id && !local && <Check className="ml-auto" />}
                </CommandItem>
              ))}
            </CommandGroup>
            <CommandGroup heading="Local models">
              {localModels.map((m) => (
                <CommandItem
                  key={m.id}
                  value={`local ${m.label} ${m.id}`}
                  disabled={!opencode?.ready}
                  onSelect={() => void chooseLocal(m.id)}
                >
                  <Boxes className="size-3.5" />
                  <span className="truncate">{localLabel(m.label, m.id)}</span>
                  {!canSwitchAgent && thread.provider !== "opencode" && (
                    <span className="text-xs text-muted-foreground">handoff</span>
                  )}
                  {thread.model === m.id && local && <Check className="ml-auto" />}
                </CommandItem>
              ))}
              {/* Downloading models happens on the computer, not from the phone. */}
              {localModels.length === 0 && !mobile && (
                <CommandItem
                  value="local models download"
                  onSelect={() => {
                    setOpen(false);
                    set({ view: opencode ? "models" : "agents" });
                  }}
                >
                  <Download className="size-3.5" />
                  <span className="truncate text-muted-foreground">
                    {opencode
                      ? "Download a free model that runs here"
                      : "Add OpenCode to use local models"}
                  </span>
                </CommandItem>
              )}
            </CommandGroup>
            {custom && (
              <CommandGroup>
                <CommandItem value={`custom:${typed}`} onSelect={() => chooseModel(typed)}>
                  Use <span className="font-mono">{typed}</span>
                </CommandItem>
              </CommandGroup>
            )}
            <CommandGroup heading={`${agentName} models`}>
              <CommandItem
                value={`auto ${autoLabel ?? "provider default"}`}
                onSelect={() => chooseModel(null)}
              >
                <ProviderIcon id={thread.provider} size={14} />
                <span className="truncate">{autoLabel ?? "Auto"}</span>
                {autoLabel && (
                  <span className="truncate font-mono text-xs text-muted-foreground">auto</span>
                )}
                {!thread.model && <Check className="ml-auto" />}
              </CommandItem>
              {models.map((m) => {
                const label =
                  formatModelLabel(m.id) !== m.id ? formatModelLabel(m.id) : m.label || m.id;
                return (
                  <CommandItem
                    key={m.id}
                    value={`${label} ${m.id}`}
                    onSelect={() => chooseModel(m.id)}
                  >
                    <ProviderIcon id={thread.provider} size={14} />
                    <span className="truncate">{label}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{m.id}</span>
                    {thread.model === m.id && <Check className="ml-auto" />}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

/** OpenCode lists Rig's local (Ollama) models as `ollama/<name>`. */
function isLocalModel(id: string | null | undefined): boolean {
  return !!id && id.startsWith("ollama/");
}

/** "Qwen3 8B (local)" → "Qwen3 8B": the group heading already says local. */
function localLabel(label: string, id: string): string {
  return (label || id.replace(/^ollama\//, "")).replace(/\s*\(local\)$/, "");
}

function modeToggleLabel(mode: ApprovalMode, perTool: boolean): string {
  if (!perTool && mode === "ask") return "Read-only";
  return APPROVAL_MODE_LABELS[mode];
}

function ModeIcon({ mode }: { mode: ApprovalMode }) {
  if (mode === "auto_edits") return <Shield />;
  if (modeAutoApprovesAll(mode)) return <ShieldAlert />;
  return <ShieldCheck />;
}

export function ModeToggle({ thread, agent }: { thread: Thread; agent: string }) {
  const [open, setOpen] = useState(false);
  const perTool =
    useRig((s) => s.providers.find((p) => p.id === thread.provider)?.capabilities.approvals) !==
    "none";
  const modes = perTool ? APPROVAL_MODES_PER_TOOL : APPROVAL_MODES_CURSOR_CLI;
  const hint = `${agent}: ${APPROVAL_MODE_HINTS[thread.mode]}${
    !perTool && thread.mode === "auto_edits"
      ? " This agent runs read-only unless you pick Auto-approve or Full access."
      : ""
  }`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Hint text={hint}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={modeToggleLabel(thread.mode, perTool)}
            className={cn(composerControl, "cursor-pointer outline-none")}
          >
            <ModeIcon mode={thread.mode} />
            <span className="truncate max-sm:hidden">{modeToggleLabel(thread.mode, perTool)}</span>
            <ChevronDown />
          </button>
        </PopoverTrigger>
      </Hint>
      <PopoverContent className="w-64 p-0" align="start">
        <Command>
          <CommandList>
            <CommandGroup>
              {modes.map((mode) => (
                <CommandItem
                  key={mode}
                  value={mode}
                  onSelect={() => {
                    void run({ type: "thread.setMode", threadId: thread.id, mode });
                    setOpen(false);
                  }}
                >
                  <ModeIcon mode={mode} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>{modeToggleLabel(mode, perTool)}</span>
                    <span className="text-xs text-muted-foreground">
                      {APPROVAL_MODE_HINTS[mode]}
                    </span>
                  </span>
                  {thread.mode === mode && <Check className="ml-auto shrink-0" />}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
