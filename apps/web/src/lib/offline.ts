/**
 * Phone app without a connection: it keeps showing what the Mac last sent (projects and threads
 * come from the workspace restore in store.ts, recent messages and the queue are saved here), lets
 * you start threads and write messages, and sends them once the Mac is reachable again.
 */
import type { Command, Thread, ThreadEvent } from "@rigcode/contracts";
import {
  get,
  moveComposerDraft,
  type Queued,
  selectThread,
  set,
  showToast,
  useRig,
} from "../store";
import { activeComputer } from "./computers";
import { request } from "./connection";
import { mobile } from "./native";

const DRAFT = "draft-";
export const isDraftId = (id: string) => id.startsWith(DRAFT);
export const draftsOf = (threads: Record<string, Thread>) =>
  Object.fromEntries(Object.entries(threads).filter(([id]) => isDraftId(id)));

const EVENTS_KEY = "rig.phone.events";
const QUEUE_KEY = "rig.phone.queue";
const DRAFTS_KEY = "rig.phone.drafts";
const MAX_THREADS_WITH_EVENTS = 30;
const MAX_EVENTS = 300;

function save() {
  const s = get();
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(draftsOf(s.threads)));
    localStorage.setItem(QUEUE_KEY, JSON.stringify(s.queued));
  } catch {
    // images in queued messages can be large; they stay in memory until sent
  }
  const recent = Object.keys(s.events)
    .map((id) => s.threads[id])
    .filter((t): t is Thread => !!t && !isDraftId(t.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_THREADS_WITH_EVENTS);
  const events: Record<string, ThreadEvent[]> = {};
  for (const t of recent) events[t.id] = (s.events[t.id] ?? []).slice(-MAX_EVENTS);
  try {
    localStorage.setItem(EVENTS_KEY, JSON.stringify(events));
  } catch {
    try {
      localStorage.removeItem(EVENTS_KEY); // over quota: projects and threads still restore
    } catch {}
  }
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

let saveTimer: ReturnType<typeof setTimeout> | undefined;

const DESKTOP_QUEUE_KEY = "rig.queue";

/**
 * The desktop window keeps its queue across a reload (or the reload after a crash). Only the text
 * is kept: images and documents can be large, so a queued message keeps only its text.
 */
function keepDesktopQueue() {
  const saved = read<Record<string, Queued[]>>(DESKTOP_QUEUE_KEY, {});
  if (Object.keys(saved).length) set({ queued: saved });
  useRig.subscribe((s, prev) => {
    if (s.queued === prev.queued) return;
    const queued = Object.fromEntries(
      Object.entries(s.queued)
        .filter(([, q]) => q.length)
        .map(([id, q]) => [id, q.map((m) => ({ ...m, images: [], files: [] }))]),
    );
    try {
      if (Object.keys(queued).length)
        localStorage.setItem(DESKTOP_QUEUE_KEY, JSON.stringify(queued));
      else localStorage.removeItem(DESKTOP_QUEUE_KEY);
    } catch {}
  });
}

/** Call once at startup, before connecting. Outside the phone app it only keeps the queue. */
export function installOffline() {
  if (!mobile) return keepDesktopQueue();
  const drafts = read<Record<string, Thread>>(DRAFTS_KEY, {});
  set((s) => ({
    threads: { ...s.threads, ...drafts },
    events: { ...read<Record<string, ThreadEvent[]>>(EVENTS_KEY, {}), ...s.events },
    queued: read<Record<string, Queued[]>>(QUEUE_KEY, {}),
  }));
  useRig.subscribe((s, prev) => {
    if (s.threads === prev.threads && s.events === prev.events && s.queued === prev.queued) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 800);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") save();
  });
}

const outboxKey = (computerId: string) => `rig.phone.outbox.${computerId}`;
type Outbox = { drafts: Record<string, Thread>; queued: Record<string, Queued[]> };

/**
 * Forget what one Mac sent (when switching to another or forgetting it). What was written offline
 * for `fromId` (threads started offline and queued messages) is set aside under that computer and
 * comes back when the phone switches to it again; pass null to drop it (forgetting a computer).
 */
export function clearPhoneCache(fromId: string | null) {
  const s = get();
  if (fromId) {
    const drafts = draftsOf(s.threads);
    const queued = Object.fromEntries(Object.entries(s.queued).filter(([, q]) => q.length));
    try {
      if (Object.keys(drafts).length || Object.keys(queued).length)
        localStorage.setItem(
          outboxKey(fromId),
          JSON.stringify({ drafts, queued } satisfies Outbox),
        );
      else localStorage.removeItem(outboxKey(fromId));
    } catch {
      showToast(
        "Couldn't keep the unsent messages for that computer: the phone's storage is full.",
      );
    }
  }
  for (const key of [EVENTS_KEY, QUEUE_KEY, DRAFTS_KEY, "rig.workspace"])
    try {
      localStorage.removeItem(key);
    } catch {}
  const toId = activeComputer()?.id;
  const kept = toId ? read<Outbox>(outboxKey(toId), { drafts: {}, queued: {} }) : null;
  if (toId)
    try {
      localStorage.removeItem(outboxKey(toId));
    } catch {}
  set({
    server: null,
    providers: [],
    projects: {},
    threads: kept?.drafts ?? {},
    events: {},
    queued: kept?.queued ?? {},
    selectedThreadId: null,
  });
}

/**
 * Switching between a computer and its cloud computer: keep the projects, threads, drafts and
 * queue, and give messages that were refused another go there. Only the messages are dropped:
 * the other side numbers its own, so they're loaded fresh from it.
 */
export function carryOver() {
  set((s) => ({
    events: Object.fromEntries(
      Object.keys(s.events)
        .filter(isDraftId)
        .map((id) => [id, s.events[id] ?? []]),
    ),
    queued: Object.fromEntries(
      Object.entries(s.queued).map(([id, q]) => [id, q.map((m) => ({ ...m, failed: undefined }))]),
    ),
  }));
  try {
    localStorage.removeItem(EVENTS_KEY);
  } catch {}
}

/** Drops what was set aside for a computer that's been forgotten. */
export function dropOutbox(computerId: string) {
  try {
    localStorage.removeItem(outboxKey(computerId));
  } catch {}
}

// ---------- Commands while offline ----------

function notConnected(): Error {
  const c = activeComputer();
  return new Error(
    c
      ? `Not connected to ${c.name}. This works again once it's back online.`
      : "Not connected to a computer. Connect one in Settings to do this.",
  );
}

function patchDraft(id: string, patch: Partial<Thread>) {
  const t = get().threads[id];
  if (!t) throw notConnected();
  const next = { ...t, ...patch, updatedAt: Date.now() };
  set((s) => ({ threads: { ...s.threads, [id]: next } }));
  return next;
}

/**
 * What a command does with no Mac reachable. Threads started offline (drafts) can be set up
 * fully; anything that needs the Mac says so.
 */
export async function offlineRequest(cmd: Command): Promise<unknown> {
  switch (cmd.type) {
    case "thread.create": {
      if (!get().projects[cmd.projectId]) throw notConnected();
      const now = Date.now();
      const thread: Thread = {
        id: `${DRAFT}${crypto.randomUUID()}`,
        projectId: cmd.projectId,
        title: "New thread",
        provider: cmd.provider ?? "claude",
        model: cmd.model ?? null,
        worktree: null,
        archivedAt: null,
        parentThreadId: null,
        sessionId: null,
        mode: "ask",
        status: "idle",
        lastSeq: 0,
        saveTokens: cmd.saveTokens ?? false,
        costUsd: 0,
        tokens: 0,
        createdAt: now,
        updatedAt: now,
      };
      set((s) => ({
        threads: { ...s.threads, [thread.id]: thread },
        events: { ...s.events, [thread.id]: [] },
      }));
      return thread;
    }
    case "thread.history":
      return []; // what's saved is already shown
    case "thread.setMode":
      if (isDraftId(cmd.threadId)) return patchDraft(cmd.threadId, { mode: cmd.mode });
      break;
    case "thread.setProvider":
      if (isDraftId(cmd.threadId))
        return patchDraft(cmd.threadId, { provider: cmd.provider, model: null });
      break;
    case "thread.setModel":
      if (isDraftId(cmd.threadId)) return patchDraft(cmd.threadId, { model: cmd.model });
      break;
    case "thread.rename":
      if (isDraftId(cmd.threadId)) return patchDraft(cmd.threadId, { title: cmd.title.trim() });
      break;
    case "thread.setArchived":
      if (isDraftId(cmd.threadId))
        return patchDraft(cmd.threadId, { archivedAt: cmd.archived ? Date.now() : null });
      break;
    case "thread.delete":
      if (isDraftId(cmd.threadId)) {
        removeLocal(cmd.threadId);
        return;
      }
      break;
  }
  throw notConnected();
}

function removeLocal(id: string) {
  set((s) => {
    const { [id]: _, ...threads } = s.threads;
    const { [id]: __, ...events } = s.events;
    const { [id]: ___, ...queued } = s.queued;
    return {
      threads,
      events,
      queued,
      selectedThreadId: s.selectedThreadId === id ? null : s.selectedThreadId,
    };
  });
}

// ---------- Sending what was written offline ----------

const sending = new Set<string>();
/** Threads whose in-flight message's reply should be stopped once it starts (Send now). */
const stopAfterSend = new Set<string>();
/** Queued messages being edited: they wait, with the queue behind them, until saved. */
const editing = new Set<string>();

/**
 * Sends the next queued message of a thread once its agent is free. Runs on the phone (where every
 * message goes through this outbox) and on desktop (messages written while the agent was busy),
 * from the connection whenever a thread stops running, so it doesn't matter which thread is open.
 */
export function drainQueue(threadId: string) {
  const s = get();
  const thread = s.threads[threadId];
  const next = s.queued[threadId]?.[0];
  if (!thread || !next || next.failed || thread.status === "running" || s.status !== "connected")
    return;
  if (isDraftId(threadId) || sending.has(threadId) || editing.has(next.id)) return;
  sending.add(threadId);
  set((st) => ({ sendingQueued: { ...st.sendingQueued, [next.id]: true } }));
  request({
    type: "turn.send",
    threadId,
    text: next.text,
    ...(next.images.length ? { images: next.images } : {}),
    ...(next.files?.length ? { files: next.files } : {}),
    clientId: next.id,
  })
    .then(() => {
      set((st) => ({
        queued: {
          ...st.queued,
          [threadId]: (st.queued[threadId] ?? []).filter((q) => q.id !== next.id),
        },
      }));
      // Send now was pressed for another message while this one was on its way.
      if (stopAfterSend.delete(threadId)) {
        void request({ type: "turn.interrupt", threadId }).catch((err: Error) =>
          showToast(err.message),
        );
        // No turn started (the computer already had that message): the chosen one goes now.
        // The thread is already "running" here otherwise (the server says so before it answers).
        setTimeout(() => drainQueue(threadId)); // after `finally` frees the thread
      }
    })
    .catch((err: Error) => {
      const now = stopAfterSend.delete(threadId);
      // Lost the connection on the way: it stays in the outbox and goes when the computer is back.
      if (get().status !== "connected") return;
      // Refused (agent signed out, too many running): hold it, and the queue behind it, until
      // the user retries or removes it, instead of retrying on every thread update.
      showToast(err.message);
      setQueued(threadId, next.id, { failed: err.message });
      // Send now put another message ahead of this refused one: that one can still go.
      if (now) setTimeout(() => drainQueue(threadId)); // after `finally` frees the thread
    })
    .finally(() => {
      sending.delete(threadId);
      set((st) => {
        const { [next.id]: _, ...sendingQueued } = st.sendingQueued;
        return { sendingQueued };
      });
    });
}

function setQueued(threadId: string, id: string, patch: Partial<Queued>) {
  set((st) => ({
    queued: {
      ...st.queued,
      [threadId]: (st.queued[threadId] ?? []).map((q) => (q.id === id ? { ...q, ...patch } : q)),
    },
  }));
}

/** Tries a queued message again after it was refused. */
export function retryQueued(threadId: string, id: string) {
  setQueued(threadId, id, { failed: undefined });
  drainQueue(threadId);
}

/** Holds a queued message while it's edited, so it isn't sent half-changed. */
export function editQueued(id: string) {
  editing.add(id);
}

/**
 * Saves an edited queued message (or only releases it when `text` is undefined). One left with
 * no text and nothing attached is removed.
 */
export function saveQueued(threadId: string, id: string, text?: string) {
  editing.delete(id);
  if (text !== undefined) {
    const q = get().queued[threadId]?.find((m) => m.id === id);
    const value = text.trim();
    if (q && !value && !q.images.length && !q.files?.length)
      set((st) => ({
        queued: {
          ...st.queued,
          [threadId]: (st.queued[threadId] ?? []).filter((m) => m.id !== id),
        },
      }));
    else setQueued(threadId, id, { text: value });
  }
  drainQueue(threadId);
}

/**
 * Sends a queued message without waiting for its turn: it moves to the front, and a running
 * reply is stopped so it goes as soon as the agent is free (the agent can't take a message in
 * the middle of a reply).
 */
export function sendQueuedNow(threadId: string, id: string) {
  editing.delete(id);
  set((st) => {
    const queue = st.queued[threadId] ?? [];
    const q = queue.find((m) => m.id === id);
    if (!q) return {};
    return {
      queued: {
        ...st.queued,
        [threadId]: [{ ...q, failed: undefined }, ...queue.filter((m) => m.id !== id)],
      },
    };
  });
  // The message ahead of it is on its way: its reply is stopped as soon as it starts.
  if (sending.has(threadId)) stopAfterSend.add(threadId);
  else if (get().threads[threadId]?.status === "running")
    void request({ type: "turn.interrupt", threadId }).catch((err: Error) =>
      showToast(err.message),
    );
  else drainQueue(threadId);
}

let syncing = false;

/** Creates threads started offline on the Mac, then sends everything that was queued. */
export async function syncDrafts() {
  if (syncing) return;
  syncing = true;
  try {
    for (const draft of Object.values(draftsOf(get().threads))) {
      if (!get().projects[draft.projectId]) {
        removeLocal(draft.id); // its project is gone from the Mac
        continue;
      }
      try {
        const real = await request<Thread>({
          type: "thread.create",
          projectId: draft.projectId,
          provider: draft.provider,
          model: draft.model,
          saveTokens: draft.saveTokens,
        });
        if (real.mode !== draft.mode)
          await request({ type: "thread.setMode", threadId: real.id, mode: draft.mode });
        if (draft.title !== "New thread")
          await request({ type: "thread.rename", threadId: real.id, title: draft.title });
        const queue = get().queued[draft.id] ?? [];
        const wasSelected = get().selectedThreadId === draft.id;
        removeLocal(draft.id);
        moveComposerDraft(draft.id, real.id);
        set((s) => ({
          threads: { ...s.threads, [real.id]: s.threads[real.id] ?? real },
          queued: { ...s.queued, [real.id]: [...(s.queued[real.id] ?? []), ...queue] },
        }));
        if (wasSelected) selectThread(real.id);
      } catch {
        // offline again or refused: keep the draft for the next connection
      }
    }
    for (const id of Object.keys(get().queued)) drainQueue(id);
  } finally {
    syncing = false;
  }
}
