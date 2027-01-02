import {
  type ApprovalOption,
  DEFAULT_APPROVAL_OPTIONS,
  type ProviderId,
  type ProviderStatus,
  type SecretRef,
  type Thread,
  type ThreadEvent,
  type TurnUsage,
} from "@rigcode/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  GitBranch,
  GitBranchPlus,
  Info,
  KeyRound,
  PanelTopOpen,
  ShieldAlert,
  SquareTerminal,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { useSettings } from "@/lib/settings";
import { canReadAloud, speakText } from "@/lib/speech";
import { thinkingWord } from "@/lib/thinking-words";
import { cn } from "@/lib/utils";
import { openSignIn } from "../lib/agent-sign-in";
import { loadThread, request, run } from "../lib/connection";
import { desktop } from "../lib/desktop";
import { collectThreadMedia, extractMediaFromText } from "../lib/media";
import { useFocusMode, useMacInset, useNarrow } from "../lib/narrow";
import { linkifyPaths } from "../lib/pathify";
import { isPopOutWindow, popOutThread } from "../lib/pop-out";
import { openSecret } from "../lib/secrets";
import {
  armShipNow,
  SHIP_EVENT,
  SHIP_NOW_EVENT,
  shortcutMod,
  TOGGLE_CHANGES_EVENT,
} from "../lib/shortcuts";
import { selectThread, set, showToast, useRig } from "../store";
import { ChangesPanel } from "./ChangesPanel";
import { Composer } from "./Composer";
import { FileChip } from "./FileChip";
import { IconButton } from "./IconButton";
import { Markdown } from "./Markdown";
import { MediaGalleryProvider, MediaGrid } from "./MediaGallery";
import { MenuButton } from "./mobile/MenuButton";
import { EnvironmentButton } from "./mobile/PairPhone";
import { RenameInput } from "./RenameInput";
import { TerminalPanel } from "./TerminalPanel";
import { ThoughtIcon } from "./ThoughtIcon";
import { AgentModelPicker, Hint } from "./ThreadControls";
import { type FindMatch, revealFindMatch, ThreadFindBar } from "./ThreadFind";
import { ThreadIntegrations } from "./ThreadIntegrations";
import { type RailMark, ThreadRail } from "./ThreadRail";
import { ContextWatch, SaveTokensToggle } from "./TokenSaver";
import { ToolGroup, ToolPreview, type ToolStep } from "./ToolCall";

const EMPTY: ThreadEvent[] = [];
/** A height change this big is the phone keyboard, not the composer growing a line. */
const KEYBOARD_PX = 150;

/** User bubble text with clickable local paths. */
function UserText({ text, cwd, secrets }: { text: string; cwd?: string; secrets?: SecretRef[] }) {
  if (!secrets?.length) return <>{linkifyPaths(text, cwd)}</>;
  // `$NAME` where Rig took a key out of the message: a chip that opens it in Settings.
  const byName = new Map(secrets.map((s) => [s.name, s]));
  const names = [...byName.keys()].sort((a, b) => b.length - a.length);
  const re = new RegExp(`\\$(${names.join("|")})(?![A-Z0-9_])`, "g");
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const at = m.index ?? 0;
    if (at > last) out.push(...linkifyPaths(text.slice(last, at), cwd));
    const ref = byName.get(m[1] as string) as SecretRef;
    out.push(<SecretChip key={`${at}-${ref.id}`} secret={ref} />);
    last = at + m[0].length;
  }
  if (last < text.length) out.push(...linkifyPaths(text.slice(last), cwd));
  return <>{out}</>;
}

/** A saved secret named in a message: its name and service, never the value. */
function SecretChip({ secret }: { secret: SecretRef }) {
  return (
    <button
      type="button"
      title={`Saved in Secrets (${secret.service}). Agents use it as $${secret.name}.`}
      onClick={() => openSecret(secret.id)}
      className="mx-0.5 inline-flex max-w-full translate-y-px items-center gap-1 rounded-md border border-border/70 bg-background/60 px-1.5 py-px align-baseline font-mono text-[0.85em] leading-snug text-foreground hover:bg-background focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
    >
      <KeyRound className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{secret.name}</span>
      <span className="font-sans text-muted-foreground">{secret.service}</span>
    </button>
  );
}
/** Threads whose terminal panel is open, kept while Rig runs. */
const openTerminals = new Set<string>();
type Results = Map<string, { isError: boolean; content: string }>;
type Resolved = Map<string, { decision: "allow" | "deny"; optionId?: string }>;

/** Display name of the agent behind a thread, e.g. "Claude" or "Codex". */
function useAgentName(thread: Thread) {
  const name = useRig((s) => s.providers.find((p) => p.id === thread.provider)?.name);
  if (thread.provider === "claude") return "Claude";
  return name?.replace(/ \(simulated\)$/, "") ?? thread.provider;
}

export function ThreadView({ thread }: { thread: Thread }) {
  const narrow = useNarrow();
  const macInset = useMacInset();
  const focusMode = useFocusMode();
  const events = useRig((s) => s.events[thread.id] ?? EMPTY);
  // Only whether text is streaming; the text itself is read by <LiveReply>, so a streaming reply
  // doesn't re-render the whole thread.
  const streaming = useRig((s) => Boolean(s.streaming[thread.id]));
  const project = useRig((s) => s.projects[thread.projectId]);
  const running = thread.status === "running";
  const agent = useAgentName(thread);

  useEffect(() => {
    void loadThread(thread.id);
  }, [thread.id]);

  // Index tool results and approval decisions so each card can find its partner.
  const { results, resolved } = useMemo(() => {
    const results: Results = new Map();
    const resolved: Resolved = new Map();
    for (const e of events) {
      if (e.type === "tool.result") results.set(e.toolUseId, e);
      if (e.type === "approval.resolved") resolved.set(e.approvalId, e);
    }
    return { results, resolved };
  }, [events]);
  const items = useMemo(() => groupEvents(events, results, resolved), [events, results, resolved]);
  // One rail mark per user turn — same idea as T3's timeline minimap.
  const railMarks = useMemo(() => {
    const marks: RailMark[] = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || item.kind !== "event" || item.event.type !== "user.message") continue;
      const text = item.event.text?.trim() ?? "";
      let preview: string | undefined;
      for (let j = i + 1; j < items.length; j++) {
        const next = items[j];
        if (!next) break;
        if (next.kind === "event" && next.event.type === "user.message") break;
        if (next.kind === "event" && next.event.type === "assistant.text") {
          const reply = next.event.text?.trim();
          if (reply) {
            preview = reply.length > 180 ? `${reply.slice(0, 180)}…` : reply;
            break;
          }
        }
      }
      marks.push({
        seq: item.event.seq,
        label: text.length > 80 ? `${text.slice(0, 80)}…` : text || "User message",
        preview,
      });
    }
    return marks;
  }, [items]);

  // Stick to the bottom while new output arrives, unless the user scrolled up.
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  /** Blocks instant scroll snaps while a smooth "Latest" animation runs. */
  const smoothScrolling = useRef(false);
  const smoothScrollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [atBottom, setAtBottom] = useState(true);
  const focus = useRig((s) => (s.focus?.threadId === thread.id ? s.focus.seq : null));

  const lastScrollTop = useRef(0);
  /** True only after the user scrolls/wheels away from the bottom — not when content grows. */
  const userAway = useRef(false);

  const setPinned = (next: boolean) => {
    pinned.current = next;
    userAway.current = !next;
    setAtBottom(next);
  };

  // Long threads only mount visible rows (measureElement keeps variable heights accurate).
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => 96,
    overscan: 10,
    getItemKey: (index) => {
      const item = items[index];
      return item?.kind === "tools" ? `t-${item.seq}` : `e-${item?.event.seq ?? index}`;
    },
  });

  const finishSmoothScroll = () => {
    if (!smoothScrolling.current) return;
    smoothScrolling.current = false;
    if (smoothScrollTimer.current) {
      clearTimeout(smoothScrollTimer.current);
      smoothScrollTimer.current = null;
    }
    const el = scroller.current;
    if (el) {
      // Final nudge for LiveReply / Activity sitting below the virtual list.
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
    }
    userAway.current = false;
    pinned.current = true;
    setAtBottom(true);
  };

  const scrollToBottom = () => {
    const el = scroller.current;
    if (!el) return;
    if (smoothScrollTimer.current) clearTimeout(smoothScrollTimer.current);
    smoothScrolling.current = true;
    userAway.current = false;
    pinned.current = true;
    // Hide the button while animating.
    setAtBottom(true);

    // Safety if smooth scroll APIs never settle (some engines).
    smoothScrollTimer.current = setTimeout(finishSmoothScroll, 1400);

    if (items.length > 0) {
      virtualizer.scrollToEnd({
        behavior: "smooth",
        onSettled: () => {
          // Ease the last bit if streaming footer sits past the virtual end.
          el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
          if (smoothScrollTimer.current) clearTimeout(smoothScrollTimer.current);
          smoothScrollTimer.current = setTimeout(finishSmoothScroll, 350);
        },
      });
      return;
    }

    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    const onScrollEnd = () => {
      el.removeEventListener("scrollend", onScrollEnd);
      finishSmoothScroll();
    };
    el.addEventListener("scrollend", onScrollEnd);
  };

  // Stick to bottom only when thread content changes — never on every render (that fights scroll).
  // biome-ignore lint/correctness/useExhaustiveDependencies: stick to the bottom when content changes, as the comment above says
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    // Jump to a message picked in search, once it has loaded.
    if (focus !== null) {
      const index = items.findIndex((item) =>
        item.kind === "tools" ? item.seq === focus : item.event.seq === focus,
      );
      if (index < 0) return;
      smoothScrolling.current = false;
      setPinned(false);
      virtualizer.scrollToIndex(index, { align: "center" });
      requestAnimationFrame(() => {
        const target = el.querySelector<HTMLElement>(`[data-seq="${focus}"]`);
        if (!target) return;
        target.classList.add("rig-flash");
        setTimeout(() => target.classList.remove("rig-flash"), 1600);
      });
      set({ focus: null });
      return;
    }
    if (pinned.current && !smoothScrolling.current && !userAway.current) {
      el.scrollTop = el.scrollHeight;
      lastScrollTop.current = el.scrollTop;
    }
  }, [focus, items, streaming, running, virtualizer]);

  // Keys that scroll up count as the user moving away, like the wheel does.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onKey = (e: KeyboardEvent) => {
      if (["ArrowUp", "PageUp", "Home"].includes(e.key) || (e.key === " " && e.shiftKey))
        userAway.current = true;
    };
    el.addEventListener("keydown", onKey);
    return () => el.removeEventListener("keydown", onKey);
  }, []);

  // Streaming text / live footer grow without always re-rendering rows — stay pinned.
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    let height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const shrunk = height - el.clientHeight;
      height = el.clientHeight;
      if (pinned.current && !smoothScrolling.current && !userAway.current) {
        el.scrollTop = el.scrollHeight;
      } else if (Math.abs(shrunk) >= KEYBOARD_PX) {
        // The phone keyboard opened or closed: keep what was at the bottom in view, the way chat
        // apps lift the conversation instead of covering it. Smaller changes (the composer
        // growing a line while you type) leave what you're reading where it is.
        el.scrollTop += shrunk;
      }
      lastScrollTop.current = el.scrollTop;
    });
    observer.observe(inner);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  // New thread / empty → treat as pinned so the button stays hidden.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset scroll state when the thread changes
  useEffect(() => {
    smoothScrolling.current = false;
    userAway.current = false;
    if (smoothScrollTimer.current) {
      clearTimeout(smoothScrollTimer.current);
      smoothScrollTimer.current = null;
    }
    lastScrollTop.current = 0;
    setPinned(true);
  }, [thread.id]);
  const [renaming, setRenaming] = useState(false);

  const cwd = thread.worktree?.path ?? project?.path ?? "";
  // The thread's media is scanned once per event; the streaming reply only adds what it links,
  // and the selector returns a string, so a frame of new text without new media re-renders nothing.
  const threadMedia = useMemo(() => collectThreadMedia(events, cwd), [events, cwd]);
  const streamingMedia = useRig((s) => {
    const text = s.streaming[thread.id];
    return text
      ? extractMediaFromText(text, cwd)
          .map((m) => m.id)
          .join("\n")
      : "";
  });
  const gallery = useMemo(() => {
    if (!streamingMedia) return threadMedia;
    const items = [...threadMedia];
    const seen = new Set(items.map((i) => i.id));
    for (const m of extractMediaFromText(useRig.getState().streaming[thread.id] ?? "", cwd)) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      items.push(m);
    }
    return items;
  }, [threadMedia, streamingMedia, thread.id, cwd]);
  // Changes panel: open state is remembered; commits wait until no agent works in the project.
  const [showChanges, setShowChanges] = useState(() => localStorage.getItem("rig.changes") === "1");
  const [changeCount, setChangeCount] = useState<number | null>(null);
  // Commits wait for agents working in the same folder (this worktree, or the shared project folder).
  const folderBusy = useRig((s) =>
    thread.worktree
      ? thread.status === "running"
      : Object.values(s.threads).some(
          (t) => t.projectId === thread.projectId && !t.worktree && t.status === "running",
        ),
  );
  // The terminal's open state is per thread, for this session; ⌘J toggles it.
  const [showTerminal, setShowTerminal] = useState(() => openTerminals.has(thread.id));
  const toggleTerminal = () =>
    setShowTerminal((v) => {
      if (v) openTerminals.delete(thread.id);
      else openTerminals.add(thread.id);
      return !v;
    });
  const toggleTerminalRef = useRef(toggleTerminal);
  toggleTerminalRef.current = toggleTerminal;

  // ⌘F / Ctrl+F — find in this thread.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(0);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findMatches = useMemo(() => findInThread(items, findQuery), [items, findQuery]);
  const findMatchesRef = useRef(findMatches);
  findMatchesRef.current = findMatches;
  const findIndexRef = useRef(findIndex);
  findIndexRef.current = findIndex;

  const jumpFind = (index: number) => {
    const list = findMatchesRef.current;
    if (!list.length) return;
    const next = ((index % list.length) + list.length) % list.length;
    setFindIndex(next);
    const match = list[next];
    if (!match) return;
    const row = items.findIndex((item) =>
      item.kind === "tools" ? item.seq === match.seq : item.event.seq === match.seq,
    );
    if (row >= 0) virtualizer.scrollToIndex(row, { align: "center" });
    requestAnimationFrame(() => revealFindMatch(scroller.current, match.seq, pinned));
  };

  // Reveal the current hit when the match list changes (new query / content).
  useEffect(() => {
    if (!findOpen) return;
    if (!findMatches.length) {
      setFindIndex(0);
      return;
    }
    setFindIndex((i) => {
      const next = Math.min(i, findMatches.length - 1);
      const match = findMatches[next];
      if (match) {
        const row = items.findIndex((item) =>
          item.kind === "tools" ? item.seq === match.seq : item.event.seq === match.seq,
        );
        if (row >= 0) virtualizer.scrollToIndex(row, { align: "center" });
        requestAnimationFrame(() => revealFindMatch(scroller.current, match.seq, pinned));
      }
      return next;
    });
  }, [findMatches, findOpen, items, virtualizer]);

  useEffect(() => {
    const onToggle = () => toggleTerminalRef.current();
    window.addEventListener("rig:toggle-terminal", onToggle);
    return () => window.removeEventListener("rig:toggle-terminal", onToggle);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: jumpFind reads refs; rebind only when find opens or closes
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = shortcutMod(e);
      if (mod && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "j") {
        e.preventDefault();
        toggleTerminalRef.current();
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        e.stopPropagation();
        setFindOpen(true);
        requestAnimationFrame(() => {
          findInputRef.current?.focus();
          findInputRef.current?.select();
        });
        return;
      }
      if (mod && !e.altKey && e.key.toLowerCase() === "g") {
        if (!findOpen) return;
        e.preventDefault();
        if (e.shiftKey) jumpFind(findIndexRef.current - 1);
        else jumpFind(findIndexRef.current + 1);
        return;
      }
      if (e.key === "Escape" && findOpen) {
        e.preventDefault();
        setFindOpen(false);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [findOpen]);

  // Reset find when switching threads.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset find when the thread changes
  useEffect(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(0);
  }, [thread.id]);

  const toggleChanges = () =>
    setShowChanges((v) => {
      localStorage.setItem("rig.changes", v ? "0" : "1");
      return !v;
    });
  const toggleChangesRef = useRef(toggleChanges);
  toggleChangesRef.current = toggleChanges;
  const showChangesRef = useRef(showChanges);
  showChangesRef.current = showChanges;

  useEffect(() => {
    const onToggle = () => toggleChangesRef.current();
    const onShip = () => {
      if (!showChangesRef.current) {
        armShipNow();
        localStorage.setItem("rig.changes", "1");
        setShowChanges(true);
        return;
      }
      window.dispatchEvent(new CustomEvent(SHIP_NOW_EVENT));
    };
    window.addEventListener(TOGGLE_CHANGES_EVENT, onToggle);
    window.addEventListener(SHIP_EVENT, onShip);
    return () => {
      window.removeEventListener(TOGGLE_CHANGES_EVENT, onToggle);
      window.removeEventListener(SHIP_EVENT, onShip);
    };
  }, []);

  return (
    <MediaGalleryProvider items={gallery}>
      <div className="flex min-h-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <header className="titlebar pointer-events-none absolute inset-x-0 top-0 z-10 h-12 bg-background [.desktop_&]:h-[52px] after:pointer-events-none after:absolute after:inset-x-0 after:top-full after:h-8 after:bg-gradient-to-b after:from-background after:via-background/45 after:to-transparent after:content-['']">
            <div
              className={cn(
                "pointer-events-auto flex h-full items-center gap-2 px-3 md:px-5",
                macInset && "titlebar-mac-inset",
              )}
            >
              <MenuButton />
              <div className="flex min-w-0 flex-1 items-center gap-1 text-xs">
                {project && (
                  <>
                    <span className="truncate text-foreground/55" title={project.path}>
                      {project.name}
                    </span>
                    <span className="shrink-0 text-muted-foreground/45" aria-hidden>
                      /
                    </span>
                  </>
                )}
                {renaming ? (
                  <RenameInput
                    thread={thread}
                    onDone={() => setRenaming(false)}
                    className="h-6 min-w-0 flex-1 text-xs font-medium text-foreground/70"
                  />
                ) : (
                  <button
                    type="button"
                    title="Click to rename"
                    onClick={() => setRenaming(true)}
                    className="min-w-0 truncate rounded-sm text-left font-medium text-foreground/70 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
                  >
                    {thread.title}
                  </button>
                )}
              </div>
              <EnvironmentButton compact={narrow} />
              <SaveTokensToggle thread={thread} compact={narrow} />
              {!isPopOutWindow() && !narrow && (
                <Hint text={desktop?.popOut ? "Open in a separate window" : "Desktop only"}>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Pop out thread"
                    className="shrink-0 text-muted-foreground"
                    onClick={() => void popOutThread({ threadId: thread.id })}
                  >
                    <PanelTopOpen className="size-3.5" />
                  </Button>
                </Hint>
              )}
            </div>
          </header>

          <ThreadFindBar
            open={findOpen}
            query={findQuery}
            matchIndex={findIndex}
            matches={findMatches}
            inputRef={findInputRef}
            onQueryChange={(q) => {
              setFindQuery(q);
              setFindIndex(0);
            }}
            onClose={() => setFindOpen(false)}
            onNext={() => jumpFind(findIndexRef.current + 1)}
            onPrev={() => jumpFind(findIndexRef.current - 1)}
          />

          {thread.archivedAt && (
            <div className="relative z-20 flex items-center gap-3 border-b bg-muted/40 px-5 py-1.5 pt-12 text-2xs [.desktop_&]:pt-[52px] text-muted-foreground">
              This thread is archived. Sending a message brings it back.
              <Button
                variant="outline"
                size="xs"
                onClick={() =>
                  void run({ type: "thread.setArchived", threadId: thread.id, archived: false })
                }
              >
                Unarchive
              </Button>
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <ThreadRail
              marks={railMarks}
              scrollerRef={scroller}
              onNavigate={() => {
                setPinned(false);
              }}
            />
            {!focusMode && <ThreadIntegrations projectId={thread.projectId} />}
            <div
              ref={scroller}
              onWheel={(e) => {
                // Only user gestures unpin — content growth must not flash the Latest button.
                if (e.deltaY < 0) userAway.current = true;
              }}
              onPointerDown={(e) => {
                // Touch drags, and a mouse on the scrollbar (the scroller itself, not its rows).
                if (e.pointerType !== "mouse" || e.target === e.currentTarget)
                  userAway.current = true;
              }}
              onScroll={(e) => {
                if (smoothScrolling.current) return;
                const el = e.currentTarget;
                const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
                const goingUp = el.scrollTop < lastScrollTop.current - 1;
                lastScrollTop.current = el.scrollTop;

                // Back near the bottom stick again, but not while the user is still moving up:
                // the next row measuring would snap them straight back down.
                if (dist < 4 || (dist < 120 && !goingUp)) {
                  userAway.current = false;
                  pinned.current = true;
                  setAtBottom((prev) => (prev ? prev : true));
                  return;
                }
                if (userAway.current) {
                  pinned.current = false;
                  setAtBottom((prev) => (prev ? false : prev));
                }
                // else: still "pinned" while new rows measure taller — keep button hidden
              }}
              data-rig="thread-scroller"
              className={cn(
                "rig-scroll absolute inset-0",
                !thread.archivedAt && "pt-12 [.desktop_&]:pt-[52px]",
                events.length === 0 && !running && "flex flex-col",
              )}
            >
              <div
                ref={content}
                className={cn(
                  "mx-auto w-full min-w-0 max-w-[46rem] px-5 py-6 text-sm",
                  events.length === 0 && !running && "my-auto",
                )}
              >
                {events.length === 0 && !running && (
                  <div className="flex flex-col items-center gap-3 text-center">
                    <AgentModelPicker thread={thread} events={events} variant="hero" />
                    <p className="text-muted-foreground">
                      Ask {agent} to do something in {project?.name}.
                    </p>
                  </div>
                )}
                {items.length > 0 ? (
                  <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                    {virtualizer.getVirtualItems().map((row) => {
                      const item = items[row.index];
                      if (!item) return null;
                      return (
                        <div
                          key={row.key}
                          data-index={row.index}
                          ref={virtualizer.measureElement}
                          className="absolute top-0 left-0 w-full pb-4"
                          style={{ transform: `translateY(${row.start}px)` }}
                        >
                          {item.kind === "tools" ? (
                            <div data-seq={item.seq} className="group/msg">
                              <ToolGroup
                                steps={item.steps}
                                cwd={cwd}
                                live={running && isLastWork(items, row.index)}
                              />
                              {item.done ? <TurnDoneLine done={item.done} /> : null}
                            </div>
                          ) : (
                            <div
                              data-seq={item.event.seq}
                              className="group/msg rounded-lg empty:hidden"
                            >
                              <EventItem
                                event={item.event}
                                resolved={resolved}
                                running={running}
                                threadId={thread.id}
                                agent={agent}
                                provider={thread.provider}
                                cwd={cwd}
                                done={item.done}
                              />
                              {item.done && item.event.type !== "assistant.text" ? (
                                <TurnDoneLine done={item.done} />
                              ) : null}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
                {streaming && <LiveReply threadId={thread.id} cwd={cwd} />}
                {running && !streaming && (
                  <Activity thread={thread} agent={agent} events={events} results={results} />
                )}
                {!running && !!thread.background && <BackgroundWork tasks={thread.background} />}
              </div>
            </div>
            <div
              data-rig="latest"
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center transition-[opacity,transform] duration-200 ease-out",
                atBottom || (events.length === 0 && !running)
                  ? "translate-y-2 opacity-0"
                  : "translate-y-0 opacity-100",
              )}
              aria-hidden={atBottom || (events.length === 0 && !running)}
            >
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={atBottom}
                onClick={scrollToBottom}
                data-rig="latest-button"
                className={cn(
                  "pointer-events-auto h-8 gap-1.5 rounded-full border bg-background/90 px-3 text-xs shadow-md backdrop-blur-sm",
                  (atBottom || (events.length === 0 && !running)) && "pointer-events-none",
                )}
                aria-label="Scroll to bottom"
              >
                <ArrowDown className="size-3.5" />
                Latest
              </Button>
            </div>
          </div>

          <div data-rig="dock">
            <div className="px-3 md:px-5">
              <ContextWatch thread={thread} events={events} running={running} />
            </div>
            <Composer
              thread={thread}
              agent={agent}
              events={events}
              footer={
                <>
                  <Hint text="A shell in this thread's folder (⌘J)">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-pressed={showTerminal}
                      onClick={toggleTerminal}
                      className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                    >
                      <SquareTerminal className="size-3.5" />
                      <span className="hidden sm:inline">Terminal</span>
                    </Button>
                  </Hint>
                  <Hint text="Show changed files and commit (⌘⇧E)">
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-pressed={showChanges}
                      onClick={toggleChanges}
                      className="h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground"
                    >
                      <GitBranch className="size-3.5" />
                      <span className="hidden sm:inline">Changes</span>
                      {changeCount ? (
                        <Badge variant="secondary" className="h-4 min-w-4 px-1 text-3xs">
                          {changeCount}
                        </Badge>
                      ) : null}
                    </Button>
                  </Hint>
                </>
              }
            />
          </div>
          {showTerminal && (
            <TerminalPanel
              projectId={thread.projectId}
              threadId={thread.id}
              onClose={toggleTerminal}
            />
          )}
        </div>
        {showChanges && (
          <ChangesPanel
            key={thread.worktree?.path ?? thread.projectId}
            projectId={thread.projectId}
            threadId={thread.worktree ? thread.id : undefined}
            agentRunning={folderBusy}
            onClose={toggleChanges}
            onCount={setChangeCount}
            defaultTitle={thread.title === "New thread" ? "" : thread.title}
          />
        )}
      </div>
    </MediaGalleryProvider>
  );
}

const HIDDEN_TOOLS = new Set(["ToolSearch"]);

type TurnDone = {
  /** seq of the turn.completed event, for branching. */
  seq: number;
  at: number;
  durationMs?: number;
  /** This turn's cost and tokens (not the session's running total). */
  costUsd?: number;
  tokens?: number;
  usage?: TurnUsage;
  billing?: "subscription" | "api";
  turnRef?: string;
};

/** Nothing but approval prompts after this item: its steps are still in progress (one may be waiting for an answer). */
function isLastWork(items: Item[], index: number): boolean {
  for (let i = index + 1; i < items.length; i++) {
    const it = items[i];
    if (it?.kind !== "event" || it.event.type !== "approval.requested") return false;
  }
  return true;
}

type Item =
  | { kind: "event"; event: ThreadEvent; done?: TurnDone }
  | { kind: "tools"; seq: number; steps: ToolStep[]; done?: TurnDone };

/** Case-insensitive substring match across visible turns (messages, tools, notices). */
function findInThread(items: Item[], query: string): FindMatch[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: FindMatch[] = [];
  for (const item of items) {
    if (item.kind === "tools") {
      const hay = item.steps
        .map((s) => {
          const input =
            s.input && typeof s.input === "object"
              ? JSON.stringify(s.input)
              : String(s.input ?? "");
          return `${s.name}\n${input}\n${s.result?.content ?? ""}`;
        })
        .join("\n")
        .toLowerCase();
      if (hay.includes(q)) hits.push({ seq: item.seq });
      continue;
    }
    const e = item.event;
    let hay = "";
    switch (e.type) {
      case "user.message":
      case "assistant.text":
      case "reasoning.text":
      case "notice":
        hay = e.text;
        break;
      case "approval.requested":
        hay = `${e.title ?? ""} ${e.toolName} ${JSON.stringify(e.input ?? "")}`;
        break;
      case "plan.updated":
        hay = e.steps.map((s) => s.text).join("\n");
        break;
      case "turn.completed":
        if (e.outcome === "error") hay = e.message ?? "";
        break;
      default:
        break;
    }
    if (hay.toLowerCase().includes(q)) hits.push({ seq: e.seq });
  }
  return hits;
}

/**
 * Folds tool calls in a row into one work log item. Events that show nothing
 * (results, session info, approvals that were allowed) don't break a run.
 */
function groupEvents(events: ThreadEvent[], results: Results, resolved: Resolved): Item[] {
  const items: Item[] = [];
  let run: Extract<Item, { kind: "tools" }> | null = null;
  // Older turns only carry Claude's running totals: this turn's share is the rise since the last.
  let prevCost = 0;
  let prevTokens = 0;
  for (const e of events) {
    // Claude loading its own tool list: bookkeeping, not work.
    if (e.type === "tool.call" && HIDDEN_TOOLS.has(e.name)) continue;
    if (e.type === "tool.call") {
      const step = {
        id: e.toolUseId,
        name: e.name,
        input: (e.input ?? {}) as Record<string, unknown>,
        result: results.get(e.toolUseId),
      };
      if (run) run.steps.push(step);
      else {
        run = { kind: "tools", seq: e.seq, steps: [step] };
        items.push(run);
      }
      continue;
    }
    // Fold success stats onto the previous row so they share hover with copy/speak.
    let own: { cost?: number; tokens?: number } = {};
    if (e.type === "turn.completed") {
      const cost = e.costUsd ?? 0;
      const tok = e.tokens ?? 0;
      own =
        e.turnCostUsd !== undefined || e.usage
          ? {
              cost: e.turnCostUsd,
              tokens: e.usage ? e.usage.input + e.usage.output + e.usage.cacheWrite : undefined,
            }
          : {
              cost: cost >= prevCost ? cost - prevCost : cost,
              tokens: tok >= prevTokens ? tok - prevTokens : tok,
            };
      if (cost || tok) {
        prevCost = cost;
        prevTokens = tok;
      }
    }
    if (e.type === "turn.completed" && e.outcome === "success") {
      const prev = items[items.length - 1];
      if (prev) {
        prev.done = {
          seq: e.seq,
          at: e.createdAt,
          durationMs: e.durationMs,
          costUsd: own.cost,
          tokens: own.tokens,
          usage: e.usage,
          billing: e.billing,
          turnRef: e.turnRef,
        };
        run = null;
        continue;
      }
    }
    const silent =
      e.type === "tool.result" ||
      e.type === "approval.resolved" ||
      e.type === "session.init" ||
      e.type === "plan.updated" ||
      e.type === "turn.started" ||
      (e.type === "approval.requested" && resolved.get(e.approvalId)?.decision === "allow");
    if (silent) continue;
    run = null;
    items.push({ kind: "event", event: e });
  }
  return items;
}

/** The reply as it streams in. */
function LiveReply({ threadId, cwd }: { threadId: string; cwd: string }) {
  const text = useRig((s) => s.streaming[threadId] ?? "");
  const media = useMemo(() => extractMediaFromText(text, cwd), [text, cwd]);
  return (
    <div>
      <Markdown text={text} cwd={cwd} live />
      <MediaGrid items={media} />
    </div>
  );
}

/**
 * What the agent is doing while nothing is streaming: its live thinking when the provider shares
 * it, otherwise a cycling status verb. After 1 minute, swaps to "taking longer than normal".
 * After 2 minutes, re-checks the Rig connection and that provider's readiness. Hidden while a
 * tool runs, since its card shows that.
 */
function Activity(props: {
  thread: Thread;
  agent: string;
  events: ThreadEvent[];
  results: Results;
}) {
  const { thread, agent, events, results } = props;
  const thinking = useRig((s) => s.thinking[thread.id] ?? "");
  const connStatus = useRig((s) => s.status);
  const last = events[events.length - 1];
  const since = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--)
      if (events[i]?.type === "user.message") return events[i]?.createdAt ?? Date.now();
    return Date.now();
  }, [events]);
  /** True when the agent hasn't produced any reply/tool/reasoning since the last user message. */
  const noAgentOutput = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (!e) continue;
      if (e.type === "user.message") return true;
      if (
        e.type === "assistant.text" ||
        e.type === "tool.call" ||
        e.type === "reasoning.text" ||
        e.type === "session.init"
      )
        return false;
    }
    return true;
  }, [events]);
  const [now, setNow] = useState(Date.now);
  const [healthChecking, setHealthChecking] = useState(false);
  const [healthIssue, setHealthIssue] = useState<string | null>(null);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  const overdue = seconds >= 120;
  // A boolean, not the text: reasoning streams many times a second and each change would re-run
  // the check below (which re-probes every agent CLI on the server).
  const hasThinking = !!thinking.trim();
  useEffect(() => {
    if (!overdue) {
      setHealthChecking(false);
      setHealthIssue(null);
      return;
    }
    let cancelled = false;
    const check = async () => {
      setHealthChecking(true);
      if (connStatus !== "connected") {
        if (!cancelled) {
          setHealthIssue("Connection lost — reconnecting…");
          setHealthChecking(false);
        }
        return;
      }
      try {
        const providers = await request<ProviderStatus[]>({
          type: "providers.list",
          refresh: true,
        });
        if (cancelled) return;
        const p = providers.find((x) => x.id === thread.provider);
        if (!p?.ready) {
          setHealthIssue(p?.detail ?? `${agent} isn't ready right now`);
        } else if (noAgentOutput && !hasThinking) {
          setHealthIssue(`${agent} hasn't responded yet — Stop and try again if it looks stuck`);
        } else {
          setHealthIssue(null);
        }
      } catch {
        if (!cancelled) setHealthIssue("Couldn't reach the Rig server");
      } finally {
        if (!cancelled) setHealthChecking(false);
      }
    };
    void check();
    const t = setInterval(() => void check(), 30_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [overdue, thread.provider, agent, connStatus, noAgentOutput, hasThinking]);
  if (last?.type === "tool.call" && !results.has(last.toolUseId)) return null;
  if (last?.type === "approval.requested") return null;
  const tail = thinking.trim().split("\n").filter(Boolean).slice(-3).join("\n");
  const reconnecting = overdue && connStatus !== "connected";
  const liveIssue = reconnecting ? "Reconnecting" : healthIssue;
  const word = thinkingWord(seconds);
  const label = tail
    ? "Thinking"
    : seconds >= 60
      ? "Taking longer than normal"
      : word.charAt(0).toUpperCase() + word.slice(1);
  return (
    <div className="space-y-1.5 text-muted-foreground">
      <div className="flex flex-nowrap items-center gap-1.5 text-xs whitespace-nowrap">
        <ThoughtIcon active className="size-3.5" />
        <span className="rig-shimmer">{label}</span>
        {seconds >= 2 && (
          <span className="tabular-nums text-muted-foreground/60">· {formatElapsed(seconds)}</span>
        )}
      </div>
      {overdue && (healthChecking || liveIssue) && (
        <LiveNotice
          kind={reconnecting ? "reconnecting" : liveIssue ? "issue" : "checking"}
          text={reconnecting ? null : liveIssue}
        />
      )}
      {tail && (
        <div className="line-clamp-3 border-l pl-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground/80">
          {tail}
        </div>
      )}
    </div>
  );
}

/**
 * The agent replied but left work running (a render, a test run, a helper agent). It reports
 * back by itself when that finishes, so the thread says it isn't done yet.
 */
function BackgroundWork({ tasks }: { tasks: number }) {
  return (
    <div className="flex flex-nowrap items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
      <ThoughtIcon active className="size-3.5" />
      <span className="rig-shimmer">Working in the background</span>
      <span className="tabular-nums text-muted-foreground/60">
        · {tasks === 1 ? "1 task" : `${tasks} tasks`}
      </span>
    </div>
  );
}

/** Two dots joined by a moving dashed line: the link to the computer being made again. */
function LinkGlyph() {
  return (
    <svg viewBox="0 0 22 10" aria-hidden className="h-2.5 w-[22px] shrink-0 text-sky-500">
      <circle cx="3" cy="5" r="2.25" fill="currentColor" />
      <line
        x1="7"
        y1="5"
        x2="15"
        y2="5"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        className="rig-link-dash"
      />
      <circle cx="19" cy="5" r="2.25" fill="currentColor" className="rig-link-far" />
    </svg>
  );
}

/**
 * A small chip under a long-running turn: the connection coming back, a check in progress, or
 * why the agent may be stuck. Theme colors, not a warning color: none of these is an error yet.
 */
function LiveNotice({
  kind,
  text,
}: {
  kind: "reconnecting" | "checking" | "issue";
  text: string | null;
}) {
  return (
    <div
      role="status"
      className="inline-flex max-w-full items-center gap-2 rounded-full border bg-card/70 py-1 pr-3 pl-2.5 text-2xs text-foreground/80 shadow-xs animate-in fade-in slide-in-from-bottom-1 duration-300"
    >
      {kind === "reconnecting" ? (
        <LinkGlyph />
      ) : kind === "checking" ? (
        <Spinner className="size-3 shrink-0 text-muted-foreground" />
      ) : (
        <Info className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      {kind === "reconnecting" ? (
        <span className="truncate">
          <span className="font-medium text-foreground">Reconnecting</span>
          <span className="text-muted-foreground"> · your agent keeps working</span>
        </span>
      ) : (
        <span className="min-w-0 truncate">{text ?? "Checking the connection…"}</span>
      )}
    </div>
  );
}

/** Live elapsed time: "12s", "2m 32s", "1h 5m". */
function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return s > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${h}h ${m}m` : `${h}h`;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

/** Turn duration for the completion line: "7.7s", "45s", "2m 5s". */
function formatCompletedIn(durationMs: number): string {
  const sec = durationMs / 1000;
  if (sec < 60) return `${sec < 10 ? sec.toFixed(1) : Math.round(sec)}s`;
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

const compact = (n: number) =>
  n >= 1_000_000
    ? `${(n / 1_000_000).toFixed(1)}M`
    : n >= 1000
      ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`
      : String(n);

/** "12:41" today, "Dec 17, 12:41" before. */
export function messageTime(at: number) {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

function formatDone(done: TurnDone) {
  const parts = [
    done.durationMs ? `Completed in ${formatCompletedIn(done.durationMs)}` : "Completed",
    messageTime(done.at),
  ];
  if (done.tokens) parts.push(`${compact(done.tokens)} tokens`);
  if (done.costUsd)
    parts.push(`$${done.costUsd < 0.01 ? done.costUsd.toFixed(4) : done.costUsd.toFixed(2)}`);
  return parts.join(" · ");
}

/** Full breakdown for the hover title. */
function doneDetail(done: TurnDone) {
  const lines = [new Date(done.at).toLocaleString()];
  const u = done.usage;
  if (u)
    lines.push(
      `New input ${u.input.toLocaleString()} · output ${u.output.toLocaleString()} · cache writes ${u.cacheWrite.toLocaleString()}`,
      `Re-read from cache ${u.cacheRead.toLocaleString()} (charged at about a tenth of new input)`,
    );
  if (done.costUsd !== undefined)
    lines.push(
      done.billing === "subscription"
        ? "Cost at API list prices; your Claude plan covers it."
        : "This turn's cost, estimated by the agent at list prices.",
    );
  return lines.join("\n");
}

/** Cost/duration line — visible on hover of the turn (same group as copy/speak). */
function TurnDoneLine({ done }: { done: TurnDone }) {
  return (
    <div
      title={doneDetail(done)}
      className="mt-1 text-2xs text-muted-foreground/70 tabular-nums opacity-0 transition-opacity group-hover/msg:opacity-100"
    >
      {formatDone(done)}
    </div>
  );
}

/** Plain text for speech / clipboard from markdown-ish assistant replies. */
function plainAssistantText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*]\([^)]+\)/g, " ")
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Opens a branch of the thread that continues from the end of the turn at `seq`. */
async function branchFrom(threadId: string, seq: number) {
  const branch = await run<Thread>({ type: "thread.branch", threadId, seq });
  if (!branch) return;
  selectThread(branch.id);
  showToast("Branched. Your next message goes on from that reply.", "info");
}

function AssistantMessage({
  text,
  cwd,
  done,
  threadId,
}: {
  text: string;
  cwd?: string;
  done?: TurnDone;
  threadId?: string;
}) {
  const media = useMemo(() => extractMediaFromText(text, cwd), [text, cwd]);
  const [copied, setCopied] = useState(false);
  const [reading, setReading] = useState(false);
  const voiceURI = useSettings((s) => s.readAloudVoice);
  const rate = useSettings((s) => s.readAloudRate);
  const stopRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      stopRef.current?.();
      stopRef.current = null;
    };
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      showToast("Couldn't copy.");
    }
  };

  const toggleRead = () => {
    if (!canReadAloud()) {
      showToast("Read aloud isn't available here.");
      return;
    }
    if (reading) {
      stopRef.current?.();
      stopRef.current = null;
      setReading(false);
      return;
    }
    const spoken = plainAssistantText(text);
    if (!spoken) return;
    setReading(true);
    stopRef.current = speakText(spoken, {
      voiceURI,
      rate,
      onDone: () => {
        stopRef.current = null;
        setReading(false);
      },
      onUnavailable: () => showToast("Update the Rig app on your phone to use read aloud."),
    });
  };

  return (
    <div>
      <Markdown text={text} cwd={cwd} />
      <MediaGrid items={media} />
      <div
        className={cn(
          "mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 transition-opacity",
          reading || copied
            ? "opacity-80"
            : "opacity-0 group-hover/msg:opacity-80 focus-within:opacity-80",
        )}
      >
        <div className="flex items-center gap-0.5">
          <IconButton
            label={copied ? "Copied" : "Copy"}
            size="icon-xs"
            onClick={() => void copy()}
            className="text-muted-foreground hover:text-foreground"
          >
            {copied ? (
              <Check className="size-3.5 text-emerald-400" />
            ) : (
              <Copy className="size-3.5" />
            )}
          </IconButton>
          <IconButton
            label={reading ? "Stop reading" : "Read aloud"}
            size="icon-xs"
            onClick={toggleRead}
            className="text-muted-foreground hover:text-foreground"
          >
            {reading ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
          </IconButton>
          {done?.turnRef && threadId ? (
            <IconButton
              label="Branch from here: a new thread that goes on from this reply, without re-sending the conversation"
              size="icon-xs"
              onClick={() => void branchFrom(threadId, done.seq)}
              className="text-muted-foreground hover:text-foreground"
            >
              <GitBranchPlus className="size-3.5" />
            </IconButton>
          ) : null}
        </div>
        {done ? (
          <span title={doneDetail(done)} className="text-2xs text-muted-foreground/70 tabular-nums">
            {formatDone(done)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

const EventItem = memo(function EventItem(props: {
  event: ThreadEvent;
  resolved: Resolved;
  running: boolean;
  threadId: string;
  agent: string;
  provider: ProviderId;
  cwd: string;
  done?: TurnDone;
}) {
  const { event: e, resolved, running, threadId, agent, provider, cwd, done } = props;
  const userSide = useSettings((s) => s.userMessageSide);
  switch (e.type) {
    case "user.message": {
      const right = userSide === "right";
      return (
        <div className={cn("flex min-w-0", right ? "justify-end" : "justify-start")}>
          <div
            className={cn(
              "flex min-w-0 max-w-[85%] flex-col gap-1.5",
              right ? "items-end" : "items-start",
            )}
          >
            {e.images?.length ? (
              <MediaGrid
                className={cn("w-full max-w-md", right ? "ml-auto" : "mr-auto")}
                items={e.images.map((img) => ({
                  id: `/__rig/attachments/${img.id}`,
                  url: `/__rig/attachments/${img.id}`,
                  label: img.name.split("/").pop() || img.name,
                }))}
              />
            ) : null}
            {e.files?.length ? (
              <div className={cn("flex max-w-full flex-wrap gap-1.5", right && "justify-end")}>
                {e.files.map((f) => (
                  <FileChip key={f.id} name={f.name} size={f.size} />
                ))}
              </div>
            ) : null}
            {e.text && (
              <div
                data-rig="bubble"
                className="min-w-0 max-w-full overflow-hidden rounded-[18px] bg-secondary px-3.5 py-2 leading-relaxed break-words whitespace-pre-wrap text-secondary-foreground [overflow-wrap:anywhere]"
              >
                <UserText text={e.text} cwd={cwd} secrets={e.secrets} />
              </div>
            )}
            <span
              title={new Date(e.createdAt).toLocaleString()}
              className="px-1 text-2xs text-muted-foreground/70 tabular-nums opacity-0 transition-opacity group-hover/msg:opacity-100"
            >
              {messageTime(e.createdAt)}
            </span>
          </div>
        </div>
      );
    }
    case "assistant.text":
      return <AssistantMessage text={e.text} cwd={cwd} done={done} threadId={threadId} />;
    case "tool.call": // shown by <ToolGroup>
      return null;
    case "approval.requested": {
      const answer = resolved.get(e.approvalId);
      if (answer) {
        const option = (e.options ?? DEFAULT_APPROVAL_OPTIONS).find(
          (o) => o.id === answer.optionId,
        );
        const label =
          option && option.id !== option.kind
            ? option.label
            : answer.decision === "allow"
              ? "Allowed"
              : "Denied";
        return (
          <div className="flex items-center gap-1 text-2xs text-muted-foreground">
            {answer.decision === "allow" ? (
              <Check className="size-3 text-emerald-400" />
            ) : (
              <X className="size-3 text-red-400" />
            )}
            {label}: {e.title ?? e.toolName}
          </div>
        );
      }
      if (!running) return null;
      return <ApprovalCard event={e} threadId={threadId} agent={agent} />;
    }
    case "notice":
      return (
        <div
          className={cn(
            "flex items-start gap-2 text-xs",
            e.level === "warning" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground",
          )}
        >
          <Info className="mt-0.5 size-3.5 shrink-0" />
          <span>
            {e.text}
            {e.secrets?.length ? (
              <>
                {" "}
                <button
                  type="button"
                  className="text-foreground underline underline-offset-2 hover:no-underline"
                  onClick={() => openSecret(e.secrets?.[0]?.id)}
                >
                  Open Secrets
                </button>
              </>
            ) : null}
          </span>
        </div>
      );
    case "reasoning.text":
      return (
        <Collapsible className="text-muted-foreground">
          <CollapsibleTrigger className="group/think flex cursor-pointer items-center gap-1.5 rounded text-xs outline-none select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
            <ChevronRight className="size-3 transition-transform group-data-[state=open]/think:rotate-90" />
            {/* Added once the agent has finished thinking; live thinking is the status row. */}
            <ThoughtIcon className="size-3.5 text-muted-foreground" /> Thought
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="mt-1 ml-1.5 border-l pl-3 whitespace-pre-wrap">{e.text}</div>
          </CollapsibleContent>
        </Collapsible>
      );
    case "turn.completed":
      // Success stats are folded onto the previous row (see groupEvents).
      if (e.outcome === "success") return null;
      if (e.outcome === "error") {
        return <TurnFailed message={e.message ?? "Unknown error"} provider={provider} />;
      }
      return <div className="text-sm text-muted-foreground">{e.message ?? "Stopped."}</div>;
    default:
      return null;
  }
});

/** A failed turn. When it's a missing sign-in, signing in is one click away, right here. */
function TurnFailed({ message, provider }: { message: string; provider: ProviderId }) {
  const status = useRig((s) => s.providers.find((p) => p.id === provider));
  const [busy, setBusy] = useState(false);
  const authish =
    status?.signedIn === false ||
    /sign[- ]?in|auth|login|not signed|api key|unauthorized|401|403/i.test(message);
  const openAgents = () => set({ view: "agents", agentsFocus: provider });
  const signIn = async () => {
    if (!status?.signIn || busy) return;
    setBusy(true);
    await openSignIn(provider);
    setBusy(false);
  };
  return (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>The turn failed</AlertTitle>
      <AlertDescription className="space-y-2 whitespace-pre-wrap">
        <div>{message}</div>
        {authish ? (
          <div className="flex flex-wrap items-center gap-2">
            {status?.signIn ? (
              <Button size="xs" disabled={busy} onClick={() => void signIn()}>
                {busy ? <Spinner className="size-3" /> : null}
                Sign in to {status.name}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              className="border-destructive/40 bg-background/60"
              onClick={openAgents}
            >
              Open Agents
            </Button>
          </div>
        ) : null}
        {authish && status?.signIn ? (
          <div className="text-xs text-muted-foreground">
            Rig opens Terminal and runs{" "}
            <code className="font-mono text-foreground/80">{status.signIn}</code>. Finish signing in
            there, then send your message again.
          </div>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

function ApprovalCard({
  event,
  threadId,
  agent,
}: {
  event: Extract<ThreadEvent, { type: "approval.requested" }>;
  threadId: string;
  agent: string;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const options = event.options?.length ? event.options : DEFAULT_APPROVAL_OPTIONS;
  const respond = async (o: ApprovalOption) => {
    setBusy(o.id);
    await run({
      type: "approval.respond",
      threadId,
      approvalId: event.approvalId,
      decision: o.kind,
      optionId: o.id,
    });
    setBusy(null);
  };
  // The first allow option is the primary action; for private files, saying no is.
  const primary = event.sensitive
    ? options.find((o) => o.kind === "deny")
    : options.find((o) => o.kind === "allow");
  return (
    <Card
      size="sm"
      className={cn(
        "gap-3",
        event.sensitive ? "bg-red-500/5 ring-red-500/40" : "bg-amber-500/5 ring-amber-500/30",
      )}
    >
      <CardHeader>
        <CardTitle
          className={cn(
            "flex items-center gap-2 text-[13px] font-normal",
            event.sensitive
              ? "text-red-800 dark:text-red-200"
              : "text-amber-800 dark:text-amber-200",
          )}
        >
          <ShieldAlert className="size-4 shrink-0" />
          {event.title ? (
            <span>
              {agent} wants to: <span className="font-semibold">{event.title}</span>
            </span>
          ) : (
            <span>
              {agent} wants to use <span className="font-semibold">{event.toolName}</span>
            </span>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {event.sensitive && (
          <p className="text-xs text-red-800/90 dark:text-red-200/90">
            This holds keys or sign-ins. Agents rarely need it, and text in a file or web page can
            trick them into asking. Only allow it if you asked for this yourself.
          </p>
        )}
        {/* Which file an edit or write goes to: the preview only shows its contents. */}
        {typeof (event.input as { file_path?: unknown } | undefined)?.file_path === "string" && (
          <div className="font-mono text-xs break-all text-muted-foreground">
            {(event.input as { file_path: string }).file_path}
          </div>
        )}
        <ToolPreview name={event.toolName} input={(event.input ?? {}) as Record<string, unknown>} />
      </CardContent>
      <CardFooter className="flex-wrap gap-2 border-amber-500/20 bg-transparent">
        {options.map((o) => (
          <Button
            key={o.id}
            size="sm"
            disabled={busy !== null}
            variant={o === primary ? "default" : o.kind === "deny" ? "outline" : "secondary"}
            onClick={() => void respond(o)}
          >
            {busy === o.id ? <Spinner /> : o.kind === "allow" ? <Check /> : <X />} {o.label}
          </Button>
        ))}
      </CardFooter>
    </Card>
  );
}
