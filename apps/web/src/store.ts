import type {
  CloudStatus,
  FileUpload,
  ImageUpload,
  Project,
  ProviderId,
  ProviderStatus,
  ServerInfo,
  Thread,
  ThreadEvent,
  ThreadGroup,
} from "@rigcode/contracts";
import { toast } from "sonner";
import { create } from "zustand";

/** A message waiting for the agent to finish its turn. */
export type Queued = {
  id: string;
  text: string;
  images: ImageUpload[];
  /** Documents. Optional: queues saved before documents could be attached have none. */
  files?: FileUpload[];
  /** Why the computer refused it. Held (with the rest of the queue) until retried or removed. */
  failed?: string;
};

export type ConnStatus = "connecting" | "connected" | "disconnected";

const BOOTED_KEY = "rig.booted";
const WORKSPACE_KEY = "rig.workspace";

type State = {
  status: ConnStatus;
  server: ServerInfo | null;
  /** Cloud computers (desktop): setup progress, state, work to bring back. */
  cloud: CloudStatus | null;
  providers: ProviderStatus[];
  projects: Record<string, Project>;
  threads: Record<string, Thread>;
  /** Named thread clusters from `threadGroups.*` (not persisted locally). */
  threadGroups: ThreadGroup[];
  /** When set, sidebar thread lists only show members of this group. */
  selectedGroupId: string | null;
  /** Events for threads the user has opened (others load lazily). */
  events: Record<string, ThreadEvent[]>;
  /** Text being streamed for the current assistant message. */
  streaming: Record<string, string>;
  /** The model's thinking as it streams, until its answer (or a tool call) starts. */
  thinking: Record<string, string>;
  /** Messages written while the agent was busy, sent in order once it's free. Per thread. */
  queued: Record<string, Queued[]>;
  /** Ids of queued messages on their way to the computer right now: too late to edit. */
  sendingQueued: Record<string, true>;
  selectedThreadId: string | null;
  /** Main area: thread, agents, sync, usage, or settings. */
  view:
    | "thread"
    | "agents"
    | "skills"
    | "sync"
    | "usage"
    | "models"
    | "activity"
    | "cleanup"
    | "news"
    | "settings";
  /** Message to scroll to once the thread is shown (from a search hit). */
  focus: { threadId: string; seq: number } | null;
  /** Agent to scroll to and highlight once the Agents page opens (from a failed turn). */
  agentsFocus: ProviderId | null;
  /** Phone-width layout: the sidebar drawer is open. */
  drawerOpen: boolean;
};

type Workspace = Pick<State, "server" | "providers" | "projects" | "threads" | "view">;

/**
 * True once the first-launch logo has been shown. `rig.introSeen` covers people who already
 * opened Rig before this was saved on connect.
 */
export function hasBooted() {
  try {
    return (
      localStorage.getItem(BOOTED_KEY) === "1" || localStorage.getItem("rig.introSeen") === "1"
    );
  } catch {
    return false;
  }
}

function readWorkspace(): Workspace | null {
  try {
    const raw = localStorage.getItem(WORKSPACE_KEY);
    if (!raw) return null;
    const data = JSON.parse(raw) as Workspace;
    if (
      !data ||
      typeof data.server?.version !== "string" ||
      !Array.isArray(data.providers) ||
      !data.projects ||
      Array.isArray(data.projects) ||
      !data.threads ||
      Array.isArray(data.threads)
    )
      return null;
    if (
      data.view !== "thread" &&
      data.view !== "agents" &&
      data.view !== "skills" &&
      data.view !== "sync" &&
      data.view !== "usage" &&
      data.view !== "models" &&
      data.view !== "activity" &&
      data.view !== "cleanup" &&
      data.view !== "news" &&
      data.view !== "settings"
    )
      data.view = "thread";
    return data;
  } catch {
    return null;
  }
}

function persistWorkspace(s: State) {
  if (!s.server) return;
  try {
    const data: Workspace = {
      server: s.server,
      providers: s.providers,
      projects: s.projects,
      threads: s.threads,
      view: s.view,
    };
    localStorage.setItem(WORKSPACE_KEY, JSON.stringify(data));
    localStorage.setItem(BOOTED_KEY, "1");
  } catch {
    // Storage can be full or blocked. This session still works without a restore.
  }
}

const restored = readWorkspace();

export const useRig = create<State>(() => ({
  status: "connecting",
  server: restored?.server ?? null,
  cloud: null,
  providers: restored?.providers ?? [],
  projects: restored?.projects ?? {},
  threads: restored?.threads ?? {},
  threadGroups: [],
  selectedGroupId: null,
  events: {},
  streaming: {},
  thinking: {},
  queued: {},
  sendingQueued: {},
  selectedThreadId: localStorage.getItem("rig.selectedThread"),
  view: restored?.view ?? "thread",
  focus: null,
  agentsFocus: null,
  drawerOpen: false,
}));

export const set = useRig.setState;
export const get = useRig.getState;

// Picking a thread or a page from the drawer closes it.
useRig.subscribe((state, prev) => {
  if (
    state.drawerOpen &&
    prev.drawerOpen &&
    (state.view !== prev.view || state.selectedThreadId !== prev.selectedThreadId)
  )
    set({ drawerOpen: false });
});

let persistTimer: ReturnType<typeof setTimeout> | undefined;
useRig.subscribe((state, prev) => {
  if (!state.server) return;
  if (
    state.server === prev.server &&
    state.providers === prev.providers &&
    state.projects === prev.projects &&
    state.threads === prev.threads &&
    state.view === prev.view
  )
    return;
  clearTimeout(persistTimer);
  // The first connection is saved immediately so a refresh in the same moment still restores.
  if (!prev.server) {
    persistWorkspace(state);
    return;
  }
  persistTimer = setTimeout(() => persistWorkspace(get()), 200);
});

/** Merges events by seq, keeping order and dropping duplicates. */
export function mergeEvents(a: ThreadEvent[], b: ThreadEvent[]): ThreadEvent[] {
  // The usual case while a turn runs: newer events go on the end, nothing to sort.
  const last = a[a.length - 1]?.seq ?? 0;
  if (b.every((e, i) => e.seq > (i ? (b[i - 1] as ThreadEvent).seq : last))) return [...a, ...b];
  const bySeq = new Map<number, ThreadEvent>();
  for (const e of a) bySeq.set(e.seq, e);
  for (const e of b) bySeq.set(e.seq, e);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

export function selectThread(id: string | null, focusSeq?: number) {
  if (id) localStorage.setItem("rig.selectedThread", id);
  else localStorage.removeItem("rig.selectedThread");
  set({
    selectedThreadId: id,
    view: "thread",
    drawerOpen: false,
    focus: id && focusSeq ? { threadId: id, seq: focusSeq } : null,
  });
}

// ---------- Composer drafts ----------

/**
 * Unsent composer text, images and documents, per thread. The text survives a reload; the
 * attachments stay in memory.
 */
export type ComposerDraft = { text: string; images: ImageUpload[]; files: FileUpload[] };
const COMPOSER_KEY = "rig.composerDrafts";
const composerDrafts = new Map<string, ComposerDraft>();
try {
  const raw = JSON.parse(localStorage.getItem(COMPOSER_KEY) ?? "{}") as Record<string, unknown>;
  for (const [id, text] of Object.entries(raw))
    if (typeof text === "string" && text) composerDrafts.set(id, { text, images: [], files: [] });
} catch {}

let draftTimer: ReturnType<typeof setTimeout> | undefined;
function persistComposerDrafts() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const texts: Record<string, string> = {};
    for (const [id, d] of composerDrafts) if (d.text) texts[id] = d.text;
    try {
      localStorage.setItem(COMPOSER_KEY, JSON.stringify(texts));
    } catch {}
  }, 300);
}

export function composerDraft(threadId: string): ComposerDraft {
  return composerDrafts.get(threadId) ?? { text: "", images: [], files: [] };
}

export function saveComposerDraft(threadId: string, draft: ComposerDraft) {
  const before = composerDrafts.get(threadId);
  if (!draft.text && !draft.images.length && !draft.files.length) {
    if (!before) return;
    composerDrafts.delete(threadId);
  } else composerDrafts.set(threadId, draft);
  if ((before?.text ?? "") !== draft.text) persistComposerDrafts();
}

/** A thread went away, or became another one (a phone draft thread created on the computer). */
export function moveComposerDraft(from: string, to: string | null) {
  const d = composerDrafts.get(from);
  if (!d) return;
  composerDrafts.delete(from);
  if (to && !composerDrafts.has(to)) composerDrafts.set(to, d);
  persistComposerDrafts();
}

export function showToast(message: string, kind: "error" | "info" = "error") {
  // Offline: the connection banner already says so; don't repeat it for every page and request.
  if (kind === "error" && message.startsWith("Not connected") && get().status !== "connected")
    return;
  if (kind === "error") toast.error(message);
  else toast(message);
}
