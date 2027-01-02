import {
  type AvailableSkillInfo,
  DOCUMENT_EXTS,
  DOCUMENT_TYPES,
  documentExt,
  type FileUpload,
  IMAGE_TYPES,
  type ImageUpload,
  MAX_FILE_BYTES,
  MAX_FILES,
  MAX_IMAGE_BYTES,
  MAX_IMAGES,
  type Thread,
  type ThreadEvent,
} from "@rigcode/contracts";
import {
  ArrowUp,
  File,
  ListPlus,
  Mic,
  Paperclip,
  Pencil,
  SendHorizontal,
  Slash,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@/components/ui/input-group";
import { cn } from "@/lib/utils";
import { request, run } from "../lib/connection";
import { mobile, touch } from "../lib/native";
import {
  drainQueue,
  editQueued,
  isDraftId,
  retryQueued,
  saveQueued,
  sendQueuedNow,
} from "../lib/offline";
import { createThread } from "../lib/providers";
import { FOCUS_COMPOSER_EVENT, PREFILL_COMPOSER_EVENT } from "../lib/shortcuts";
import { startVoice, voiceKind } from "../lib/voice";
import {
  composerDraft,
  get,
  type Queued,
  saveComposerDraft,
  selectThread,
  set,
  showToast,
  useRig,
} from "../store";
import { FileChip } from "./FileChip";
import { PrBadge } from "./GitHubSection";
import { Img } from "./Img";
import { PlanPanel } from "./PlanPanel";
import { AgentModelPicker, ModeToggle, WorktreeToggle } from "./ThreadControls";

const NO_QUEUE: Queued[] = [];

/** "2 images", "1 file", "1 image, 3 files". */
function attachmentCount(images: number, files: number): string {
  const parts = [
    images ? `${images} image${images === 1 ? "" : "s"}` : "",
    files ? `${files} file${files === 1 ? "" : "s"}` : "",
  ];
  return parts.filter(Boolean).join(", ");
}

/** Reads a picked, pasted or dropped file as an upload, or explains why it can't be sent. */
function readImage(file: File): Promise<ImageUpload> {
  return new Promise((resolve, reject) => {
    if (!(IMAGE_TYPES as readonly string[]).includes(file.type))
      return reject(
        new Error(`${file.name || "That file"} isn't a PNG, JPEG, GIF, WebP or SVG image`),
      );
    if (file.size > MAX_IMAGE_BYTES) return reject(new Error(`${file.name} is larger than 10 MB`));
    const reader = new FileReader();
    reader.onload = () =>
      resolve({
        name: file.name || "Pasted image",
        mediaType: file.type as ImageUpload["mediaType"],
        data: String(reader.result).replace(/^data:[^,]*,/, ""),
      });
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** Reads a picked, pasted or dropped document (PDF, Office, text) as an upload. */
function readDocument(file: File): Promise<FileUpload> {
  return new Promise((resolve, reject) => {
    if (file.size > MAX_FILE_BYTES) return reject(new Error(`${file.name} is larger than 10 MB`));
    const reader = new FileReader();
    reader.onload = () =>
      resolve({ name: file.name, data: String(reader.result).replace(/^data:[^,]*,/, "") });
    reader.onerror = () => reject(new Error(`Couldn't read ${file.name}`));
    reader.readAsDataURL(file);
  });
}

/** What the file picker offers: images, and documents by type and extension (phones need both). */
const ACCEPT = [
  ...IMAGE_TYPES,
  ...new Set(Object.values(DOCUMENT_TYPES)),
  ...DOCUMENT_EXTS.map((ext) => `.${ext}`),
].join(",");

/** Bytes in a base64 string, without decoding it. */
const base64Bytes = (data: string) =>
  Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

const isImage = (file: File) => (IMAGE_TYPES as readonly string[]).includes(file.type);

export const imageUrl = (u: { mediaType: string; data: string }) =>
  `data:${u.mediaType};base64,${u.data}`;

async function sendMessage(
  threadId: string,
  item: { text: string; images: ImageUpload[]; files: FileUpload[] },
) {
  try {
    await request({
      type: "turn.send",
      threadId,
      text: item.text,
      ...(item.images.length ? { images: item.images } : {}),
      ...(item.files.length ? { files: item.files } : {}),
    });
    return true;
  } catch (err) {
    showToast((err as Error).message);
    return false;
  }
}

type Suggestion = { id: string; label: string; detail?: string; apply: () => void };

/** Rig's own commands, run here instead of being sent. */
function builtins(thread: Thread, clear: () => void): Suggestion[] {
  return [
    {
      id: "/new",
      label: "/new",
      detail: "Start a new thread in this project",
      apply: () => {
        clear();
        void createThread(thread.projectId, get().providers).then((t) => t && selectThread(t.id));
      },
    },
    {
      id: "/auto",
      label: "/auto",
      detail: "Let the agent edit and run commands without asking",
      apply: () => {
        clear();
        void run({ type: "thread.setMode", threadId: thread.id, mode: "auto" });
      },
    },
    {
      id: "/auto-edits",
      label: "/auto-edits",
      detail: "Auto-approve file edits; ask for commands when possible",
      apply: () => {
        clear();
        void run({ type: "thread.setMode", threadId: thread.id, mode: "auto_edits" });
      },
    },
    {
      id: "/full",
      label: "/full",
      detail: "Maximum autonomy (full sandbox access for Codex)",
      apply: () => {
        clear();
        void run({ type: "thread.setMode", threadId: thread.id, mode: "full" });
      },
    },
    {
      id: "/ask",
      label: "/ask",
      detail: "Ask before edits and commands",
      apply: () => {
        clear();
        void run({ type: "thread.setMode", threadId: thread.id, mode: "ask" });
      },
    },
  ];
}

/**
 * The token being typed at the caret: "@src/ma" for files, "$deb" for skills, "/rev" for a
 * leading command.
 */
function activeToken(text: string, caret: number) {
  const before = text.slice(0, caret);
  // A letter after $ (or nothing yet): "$5" is money, not a skill.
  const skill = /(^|\s)\$((?:[A-Za-z][A-Za-z0-9._-]*)?)$/.exec(before);
  if (skill)
    return {
      kind: "skill" as const,
      query: skill[2] ?? "",
      start: caret - (skill[2]?.length ?? 0) - 1,
    };
  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (mention)
    return {
      kind: "mention" as const,
      query: mention[2] ?? "",
      start: caret - (mention[2]?.length ?? 0) - 1,
    };
  const command = /^\/(\S*)$/.exec(before);
  if (command) return { kind: "command" as const, query: command[1] ?? "", start: 0 };
  return null;
}

export function Composer(props: {
  thread: Thread;
  agent: string;
  events: ThreadEvent[];
  /** Extra controls under the composer (e.g. Terminal / Changes). */
  footer?: ReactNode;
}) {
  const { thread, agent, events, footer } = props;
  // Seeded from what was left unsent in this thread (the Composer remounts per thread).
  const [text, setText] = useState(() => composerDraft(thread.id).text);
  const [images, setImages] = useState<ImageUpload[]>(() => composerDraft(thread.id).images);
  const [docs, setDocs] = useState<FileUpload[]>(() => composerDraft(thread.id).files);
  const [caret, setCaret] = useState(0);
  const [files, setFiles] = useState<string[]>([]);
  // What the @ list is doing, so an empty or failed lookup says so instead of showing nothing.
  const [filesState, setFilesState] = useState<{ loading: boolean; error?: string }>({
    loading: false,
  });
  // Skills for $: fetched when first asked for in this thread, then kept.
  const [skills, setSkills] = useState<AvailableSkillInfo[] | null>(null);
  const [skillsError, setSkillsError] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const connected = useRig((s) => s.status === "connected");
  const queue = useRig((s) => s.queued[thread.id] ?? NO_QUEUE);
  /** The queued message being edited, and its text so far. */
  const [editing, setEditing] = useState<{ id: string; text: string } | null>(null);
  const inFlight = useRig((s) => s.sendingQueued);
  const running = thread.status === "running";
  const input = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const voice = voiceKind();
  const [listening, setListening] = useState(false);
  const stopVoice = useRef<(() => void) | null>(null);
  useEffect(() => () => stopVoice.current?.(), []);

  /** Voice input: what's heard goes after what's already typed. */
  const toggleVoice = () => {
    if (listening) return stopVoice.current?.();
    const base = text && !/\s$/.test(text) ? `${text} ` : text;
    // Mac and Windows dictation type into the focused field. On a phone, focusing would just
    // pop the keyboard over the words appearing.
    if (voice === "system") input.current?.focus();
    else setListening(true);
    stopVoice.current = startVoice({
      onText: (heard) => setText(base + heard),
      onEnd: () => {
        setListening(false);
        stopVoice.current = null;
      },
      onError: (message) => showToast(message),
    });
  };

  useEffect(() => {
    saveComposerDraft(thread.id, { text, images, files: docs });
  }, [thread.id, text, images, docs]);

  // Desktop: ready to type. Phone: opening a thread shouldn't pop the keyboard over it.
  useEffect(() => {
    if (!touch) input.current?.focus();
  }, []);

  useEffect(() => {
    const onFocus = () => {
      input.current?.focus();
      const el = input.current;
      if (el) {
        const end = el.value.length;
        el.setSelectionRange(end, end);
      }
    };
    const onPrefill = (ev: Event) => {
      const text = (ev as CustomEvent<{ text?: string }>).detail?.text;
      if (typeof text !== "string" || !text.trim()) return;
      setText(text);
      requestAnimationFrame(() => {
        const el = input.current;
        if (!el) return;
        el.focus();
        const end = text.length;
        el.setSelectionRange(end, end);
      });
    };
    window.addEventListener(FOCUS_COMPOSER_EVENT, onFocus);
    window.addEventListener(PREFILL_COMPOSER_EVENT, onPrefill);
    return () => {
      window.removeEventListener(FOCUS_COMPOSER_EVENT, onFocus);
      window.removeEventListener(PREFILL_COMPOSER_EVENT, onPrefill);
    };
  }, []);

  const clear = () => {
    setText("");
    setImages([]);
    setDocs([]);
  };

  const addFiles = async (list: Iterable<File>) => {
    const all = [...list];
    // Only images and documents. Programs, app packages, archives and other binaries are refused
    // here and again on the computer, which checks what's inside.
    const refused = all.find((f) => !isImage(f) && !documentExt(f.name));
    if (refused)
      showToast(
        `${refused.name || "That file"} can't be attached. Rig takes images, PDFs, Office files and text files.`,
      );
    const imageRoom = Math.max(0, MAX_IMAGES - images.length);
    const docRoom = Math.max(0, MAX_FILES - docs.length);
    const pickedImages = all.filter(isImage);
    const pickedDocs = all.filter((f) => !isImage(f) && documentExt(f.name));
    if (pickedImages.length > imageRoom) showToast(`Up to ${MAX_IMAGES} images per message`);
    if (pickedDocs.length > docRoom) showToast(`Up to ${MAX_FILES} files per message`);
    const [imageResults, docResults] = await Promise.all([
      Promise.allSettled(pickedImages.slice(0, imageRoom).map(readImage)),
      Promise.allSettled(pickedDocs.slice(0, docRoom).map(readDocument)),
    ]);
    const failed = [...imageResults, ...docResults].find((r) => r.status === "rejected");
    if (failed) showToast((failed as PromiseRejectedResult).reason.message);
    const okImages = imageResults.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const okDocs = docResults.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    if (okImages.length) setImages((cur) => [...cur, ...okImages].slice(0, MAX_IMAGES));
    if (okDocs.length) setDocs((cur) => [...cur, ...okDocs].slice(0, MAX_FILES));
  };

  // ----- @-mentions and slash commands -----
  const token = activeToken(text, caret);
  const tokenKey = token ? `${token.kind}:${token.start}` : null;
  const open = token !== null && tokenKey !== dismissed;

  // A new @-mention starts empty, not with the last one's matches (Enter would pick those).
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the token changes
  useEffect(() => setFiles([]), [tokenKey]);

  useEffect(() => {
    if (token?.kind !== "mention") return;
    let stale = false;
    setFilesState((cur) => (cur.loading ? cur : { loading: true }));
    const t = setTimeout(() => {
      void request<string[]>({
        type: "project.files",
        projectId: thread.projectId,
        threadId: thread.worktree ? thread.id : undefined,
        query: token.query,
      })
        .then((r) => {
          if (stale) return;
          setFiles(r);
          setFilesState({ loading: false });
        })
        .catch((e: unknown) => {
          if (stale) return;
          setFiles([]);
          setFilesState({ loading: false, error: e instanceof Error ? e.message : String(e) });
        });
    }, 60);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [token?.kind, token?.query, thread.projectId, thread.id, thread.worktree]);

  const wantSkills = token?.kind === "skill";
  useEffect(() => {
    if (!wantSkills || skills) return;
    let stale = false;
    setSkillsError(null);
    void request<AvailableSkillInfo[]>({
      type: "skills.available",
      projectId: thread.projectId,
      threadId: thread.worktree ? thread.id : undefined,
    })
      .then((r) => !stale && setSkills(r))
      .catch((e: unknown) => !stale && setSkillsError(e instanceof Error ? e.message : String(e)));
    return () => {
      stale = true;
    };
  }, [wantSkills, skills, thread.projectId, thread.id, thread.worktree]);

  // The agent's own commands, from the last session it reported.
  const agentCommands = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e?.type === "session.init" && e.commands?.length) return e.commands;
    }
    return [];
  }, [events]);

  const replaceToken = (insert: string) => {
    if (!token) return;
    const next = text.slice(0, token.start) + insert + text.slice(caret);
    const at = token.start + insert.length;
    setText(next);
    setCaret(at);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.setSelectionRange(at, at);
    });
  };

  const suggestions = ((): Suggestion[] => {
    if (!token) return [];
    const q = token.query.toLowerCase();
    if (token.kind === "mention")
      return files.map((f) => ({
        id: f,
        label: f.split("/").pop() ?? f,
        detail: f,
        apply: () => replaceToken(`@${f} `),
      }));
    if (token.kind === "skill")
      return (skills ?? [])
        .map((sk) => {
          const name = sk.name.toLowerCase();
          const rank = !q
            ? 1
            : name.startsWith(q)
              ? 3
              : name.includes(q)
                ? 2
                : sk.description.toLowerCase().includes(q)
                  ? 1
                  : 0;
          return { sk, rank };
        })
        .filter((r) => r.rank > 0)
        .sort((a, b) => b.rank - a.rank || a.sk.name.localeCompare(b.sk.name))
        .slice(0, 50)
        .map(({ sk }) => ({
          id: `$${sk.name}`,
          label: `$${sk.name}`,
          detail: sk.description || (sk.scope === "personal" ? "Your skill" : "This project"),
          apply: () => replaceToken(`$${sk.name} `),
        }));
    const own = builtins(thread, clear);
    const ownIds = new Set(own.map((c) => c.id));
    const theirs = agentCommands
      .map((c) => `/${c.replace(/^\//, "")}`)
      .filter((c) => !ownIds.has(c))
      .map((c) => ({ id: c, label: c, detail: agent, apply: () => replaceToken(`${c} `) }));
    return [...own, ...theirs].filter((s) => s.id.slice(1).toLowerCase().includes(q)).slice(0, 50);
  })();
  const active = Math.min(highlight, Math.max(0, suggestions.length - 1));
  // Said in the list's place when there's nothing to pick, so @ and $ never look dead.
  const listStatus = ((): string | null => {
    if (!token || suggestions.length) return null;
    if (token.kind === "mention") {
      if (filesState.error) return `Couldn't list files: ${filesState.error}`;
      if (filesState.loading) return "Looking for files…";
      return token.query ? `No files match "${token.query}"` : "No files in this folder yet";
    }
    if (token.kind === "skill") {
      if (skillsError) return `Couldn't list skills: ${skillsError}`;
      if (!skills) return "Looking for skills…";
      if (!skills.length)
        return "No skills yet. Turn some on in Skills, or add your own to .claude/skills or .agents/skills.";
      return `No skills match "${token.query}"`;
    }
    return null;
  })();

  // ----- Sending and the queue -----

  const submit = async () => {
    const value = text.trim();
    if ((!value && !images.length && !docs.length) || (!connected && !mobile)) return;
    const item = { id: crypto.randomUUID(), text: value, images, files: docs };
    clear();
    // Phone app: every message goes through the outbox, so one sent as the computer went away
    // isn't lost. It's sent from there right away when the computer is reachable.
    if (mobile || running || queue.length || !connected || isDraftId(thread.id)) {
      set((s) => ({
        queued: { ...s.queued, [thread.id]: [...(s.queued[thread.id] ?? []), item] },
      }));
      drainQueue(thread.id);
      return;
    }
    if (!(await sendMessage(thread.id, item))) {
      setText(value); // give it back so nothing is lost
      setImages(item.images);
      setDocs(item.files);
    }
  };

  // Queued messages go out one at a time as soon as the agent is free: drainQueue runs from the
  // connection whenever the thread stops running, open or not.
  const unqueue = (id: string) => {
    set((s) => ({
      queued: { ...s.queued, [thread.id]: (s.queued[thread.id] ?? []).filter((q) => q.id !== id) },
    }));
    drainQueue(thread.id); // the one behind a removed, refused message can go now
  };

  const startEdit = (q: Queued) => {
    editQueued(q.id);
    setEditing({ id: q.id, text: q.text });
  };
  const finishEdit = (save: boolean) => {
    if (!editing) return;
    saveQueued(thread.id, editing.id, save ? editing.text : undefined);
    setEditing(null);
  };
  // The message left the queue while it was open (sent from another window, the thread deleted).
  useEffect(() => {
    if (!editing || queue.some((q) => q.id === editing.id)) return;
    saveQueued(thread.id, editing.id);
    setEditing(null);
    showToast("That message left the queue, so the edit wasn't saved.");
  }, [editing, queue, thread.id]);
  // Leaving the thread mid-edit keeps the old text and lets the queue go on.
  const editingRef = useRef(editing);
  editingRef.current = editing;
  useEffect(
    () => () => {
      if (editingRef.current) saveQueued(thread.id, editingRef.current.id);
      setEditing(null);
    },
    [thread.id],
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (open && suggestions.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setHighlight((active + step + suggestions.length) % suggestions.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        suggestions[active]?.apply();
        return;
      }
    }
    if (open && e.key === "Escape") {
      e.preventDefault();
      setDismissed(tokenKey);
      return;
    }
    // ⌘⇧↩ is Ship (global); don't insert a newline or send.
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key === "Enter") {
      e.preventDefault();
      return;
    }
    // On a phone keyboard Enter is a new line; the send button sends.
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !touch) {
      e.preventDefault();
      void submit();
    }
  };

  const empty = !text.trim() && !images.length && !docs.length;

  return (
    <div className="px-5 pt-1 pb-3">
      <PlanPanel events={events} running={running} />
      <div className="relative mx-auto w-full max-w-[46rem]">
        {open && !suggestions.length && listStatus && (
          <div
            role="status"
            className="absolute inset-x-0 bottom-full z-20 mb-2 rounded-[20px] border border-border/60 bg-popover px-3.5 py-2.5 text-xs text-muted-foreground shadow-lg"
          >
            {listStatus}
          </div>
        )}
        {open && suggestions.length > 0 && (
          <div className="absolute inset-x-0 bottom-full z-20 mb-2 max-h-72 overflow-y-auto rounded-[20px] border border-border/60 bg-popover p-1 shadow-lg">
            {suggestions.map((s, i) => (
              <button
                key={s.id}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setHighlight(i)}
                onClick={() => s.apply()}
                className={cn(
                  "flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-xs",
                  i === active && "bg-accent text-accent-foreground",
                )}
              >
                {token?.kind === "mention" ? (
                  <File className="size-3.5 shrink-0 text-muted-foreground" />
                ) : token?.kind === "skill" ? (
                  <Sparkles className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <Slash className="size-3.5 shrink-0 text-muted-foreground" />
                )}
                <span className="shrink-0 font-medium">{s.label}</span>
                {s.detail && <span className="truncate text-muted-foreground">{s.detail}</span>}
              </button>
            ))}
          </div>
        )}

        {queue.length > 0 && (
          <div className="mb-2 space-y-1">
            {queue.map((q, i) =>
              editing?.id === q.id ? (
                <div
                  key={q.id}
                  className="flex items-start gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-xs"
                >
                  <Pencil className="mt-1 size-3.5 shrink-0 text-muted-foreground" />
                  <textarea
                    // biome-ignore lint/a11y/noAutofocus: opened by the Edit button just now
                    autoFocus
                    aria-label="Edit queued message"
                    value={editing.text}
                    rows={Math.min(6, Math.max(1, editing.text.split("\n").length))}
                    onChange={(e) => setEditing({ id: q.id, text: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        finishEdit(false);
                      } else if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !touch &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        finishEdit(true);
                      }
                    }}
                    className="min-w-0 flex-1 resize-none bg-transparent py-0.5 text-foreground outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => finishEdit(false)}
                    className="shrink-0 rounded px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => finishEdit(true)}
                    className="shrink-0 rounded bg-primary px-1.5 py-0.5 font-medium text-primary-foreground hover:bg-primary/90"
                  >
                    Save
                  </button>
                </div>
              ) : (
                <div
                  key={q.id}
                  className="group/queued flex items-center gap-2 rounded-lg border border-dashed bg-card/50 px-2.5 py-1.5 text-xs text-muted-foreground"
                >
                  <ListPlus className="size-3.5 shrink-0" />
                  {q.failed ? (
                    <span className="shrink-0 text-destructive" title={q.failed}>
                      Not sent
                    </span>
                  ) : (
                    <span className="shrink-0">{i === 0 ? "Next" : `Then`}</span>
                  )}
                  <span className="truncate text-foreground/80">
                    {q.text || attachmentCount(q.images.length, q.files?.length ?? 0)}
                  </span>
                  {q.text && q.images.length + (q.files?.length ?? 0) > 0 && (
                    <span className="shrink-0">
                      +{attachmentCount(q.images.length, q.files?.length ?? 0)}
                    </span>
                  )}
                  <span className="ml-auto flex shrink-0 items-center gap-0.5">
                    {q.failed && (
                      <button
                        type="button"
                        onClick={() => retryQueued(thread.id, q.id)}
                        className="shrink-0 rounded px-1 font-medium text-foreground hover:bg-accent"
                      >
                        Retry
                      </button>
                    )}
                    {!inFlight[q.id] && (
                      <button
                        type="button"
                        aria-label="Edit queued message"
                        title="Edit"
                        onClick={() => startEdit(q)}
                        className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                      >
                        <Pencil className="size-3.5" />
                      </button>
                    )}
                    {!q.failed && connected && !inFlight[q.id] && (
                      <button
                        type="button"
                        aria-label="Send now"
                        title={running ? `Stop ${agent}'s reply and send this now` : "Send now"}
                        onClick={() => sendQueuedNow(thread.id, q.id)}
                        className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                      >
                        <SendHorizontal className="size-3.5" />
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label="Remove from queue"
                      title="Remove"
                      onClick={() => unqueue(q.id)}
                      className="rounded p-0.5 hover:bg-accent hover:text-foreground"
                    >
                      <X className="size-3.5" />
                    </button>
                  </span>
                </div>
              ),
            )}
          </div>
        )}

        <InputGroup
          data-rig="composer"
          onDragOver={(e) => {
            if (![...e.dataTransfer.items].some((i) => i.kind === "file")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            setDragging(false);
            void addFiles(e.dataTransfer.files);
          }}
          className={cn(
            "rounded-2xl border border-black/8 bg-card/80 shadow-[0_1px_2px_rgb(0_0_0/5%)] backdrop-blur-md dark:border-white/5 dark:bg-[#111]/80 dark:shadow-none dark:inset-shadow-[0_1px_0_rgb(255_255_255/3%)]",
            // Soft neutral focus, matching T3 — override InputGroup's blue ring.
            "has-[[data-slot=input-group-control]:focus-visible]:[&:not(:has([popover]_[data-slot=input-group-control]:focus-visible))]:border-foreground/15",
            "has-[[data-slot=input-group-control]:focus-visible]:[&:not(:has([popover]_[data-slot=input-group-control]:focus-visible))]:ring-2",
            "has-[[data-slot=input-group-control]:focus-visible]:[&:not(:has([popover]_[data-slot=input-group-control]:focus-visible))]:ring-foreground/5",
            dragging && "ring-2 ring-foreground/10",
          )}
        >
          {(images.length > 0 || docs.length > 0) && (
            <InputGroupAddon align="block-start" className="flex-wrap gap-2 px-3 pt-3">
              {docs.map((doc, i) => (
                <FileChip
                  // biome-ignore lint/suspicious/noArrayIndexKey: two files can share a name
                  key={`${doc.name}-${i}`}
                  name={doc.name}
                  size={base64Bytes(doc.data)}
                  onRemove={() => setDocs((cur) => cur.filter((_, j) => j !== i))}
                />
              ))}
              {images.map((img, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: two pastes can share a name
                <div key={`${img.name}-${i}`} className="group/img relative">
                  <Img
                    src={imageUrl(img)}
                    alt={img.name}
                    className="size-14 rounded-lg border object-cover"
                  />
                  <button
                    type="button"
                    aria-label={`Remove ${img.name}`}
                    onClick={() => setImages((cur) => cur.filter((_, j) => j !== i))}
                    className="absolute -top-1.5 -right-1.5 rounded-full border bg-popover p-0.5 text-muted-foreground opacity-0 shadow group-hover/img:opacity-100 hover:text-foreground focus-visible:opacity-100"
                  >
                    <X className="size-3" />
                  </button>
                </div>
              ))}
            </InputGroupAddon>
          )}
          <InputGroupTextarea
            ref={input}
            rows={2}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart);
              setHighlight(0);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onKeyDown={onKeyDown}
            onPaste={(e) => {
              const pasted = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
              // Copied cells or rich text often carry a picture of themselves too: paste the text.
              if (!pasted.length || e.clipboardData.getData("text/plain")) return;
              e.preventDefault();
              void addFiles(pasted);
            }}
            placeholder={
              running
                ? `Queue a follow-up for when ${agent} is done`
                : "Ask anything. @ files, $ skills, / commands"
            }
            className="field-sizing-content max-h-60 min-h-[3.25rem] px-4 pt-3 pb-1 text-sm leading-relaxed"
          />
          <InputGroupAddon
            align="block-end"
            className="items-center justify-between gap-1 px-2 pb-2"
          >
            <span className="flex shrink-0 items-center">
              <input
                ref={picker}
                type="file"
                accept={ACCEPT}
                multiple
                hidden
                onChange={(e) => {
                  if (e.target.files) void addFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              <InputGroupButton
                size="icon-sm"
                variant="ghost"
                aria-label="Attach images or files"
                title="Attach images, PDFs, Office or text files"
                onClick={() => picker.current?.click()}
                className="size-7 shrink-0 text-muted-foreground hover:bg-accent hover:text-foreground sm:h-6 sm:w-6"
              >
                <Paperclip className="size-3.5" />
              </InputGroupButton>
            </span>
            {/* One row at every width: the pickers shrink (and drop their labels on a phone) before the
                send button would ever move. */}
            <span className="flex min-w-0 flex-1 flex-nowrap items-center justify-end gap-1">
              <AgentModelPicker thread={thread} events={events} />
              <ModeToggle thread={thread} agent={agent} />
              {voice && (
                <InputGroupButton
                  size="icon-sm"
                  variant="ghost"
                  aria-label={listening ? "Stop voice input" : "Voice input"}
                  aria-pressed={listening}
                  title={
                    listening
                      ? "Listening… tap to stop"
                      : voice === "system"
                        ? "Dictate with your computer's voice typing"
                        : "Voice input"
                  }
                  onClick={toggleVoice}
                  // Round and the same size as Send beside it, so the two read as a pair.
                  className={cn(
                    "ml-1.5 size-7 shrink-0 rounded-full bg-foreground/[0.07] text-foreground/80 transition-colors hover:bg-foreground/[0.12] hover:text-foreground sm:size-7",
                    listening &&
                      "rig-listening bg-destructive/90 text-white hover:bg-destructive hover:text-white dark:bg-destructive/90",
                  )}
                >
                  <Mic className="size-3.5" />
                </InputGroupButton>
              )}
              {running && empty ? (
                <InputGroupButton
                  variant="destructive"
                  size="icon-sm"
                  aria-label="Stop"
                  onClick={() => run({ type: "turn.interrupt", threadId: thread.id })}
                  className="ml-1.5 size-7 rounded-full bg-destructive/90 text-white shadow-xs shadow-destructive/24 hover:bg-destructive hover:text-white sm:size-7 dark:bg-destructive/90 dark:hover:bg-destructive"
                >
                  <Square fill="currentColor" className="size-3" />
                </InputGroupButton>
              ) : (
                <InputGroupButton
                  variant="default"
                  size="icon-sm"
                  aria-label={running ? "Queue" : "Send"}
                  title={running ? "Send when the agent is done" : undefined}
                  disabled={empty || (!connected && !mobile)}
                  onClick={() => void submit()}
                  className={cn(
                    "ml-1.5 size-7 rounded-full shadow-xs transition-all duration-150 enabled:shadow-primary/24 enabled:hover:scale-105 disabled:bg-foreground/12 disabled:text-muted-foreground disabled:opacity-100 disabled:shadow-none disabled:hover:scale-100",
                  )}
                >
                  {running ? <ListPlus className="size-3.5" /> : <ArrowUp className="size-3.5" />}
                </InputGroupButton>
              )}
            </span>
          </InputGroupAddon>
        </InputGroup>

        <div className="relative flex w-full min-w-0 flex-wrap items-center gap-1 px-1 pt-2 text-xs text-muted-foreground">
          <WorktreeToggle thread={thread} />
          <PrBadge
            projectId={thread.projectId}
            threadId={thread.worktree ? thread.id : undefined}
            running={running}
          />
          <span className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-0.5">
            {footer}
          </span>
        </div>
      </div>
    </div>
  );
}
