import type {
  CloudPhoneComputer,
  CloudStatus,
  Command,
  PairingStatus,
  ServerLocation,
  ServerMessage,
  ThreadEvent,
  ThreadGroupsListResult,
} from "@rigcode/contracts";
import { get, mergeEvents, moveComposerDraft, selectThread, set, showToast } from "../store";
import { wakeDone, wakingNow } from "./cloud-wake";
import {
  activeComputer,
  noteWork,
  saveCloudComputers,
  THIS_MAC,
  updateComputer,
  useComputers,
} from "./computers";
import { desktop } from "./desktop";
import { LanSocket } from "./lan-socket";
import { useRelayed } from "./media-src";
import { mobile, web } from "./native";
import { draftsOf, drainQueue, isDraftId, offlineRequest, syncDrafts } from "./offline";
import { applyPopOutSelection, bootPopOutParams } from "./pop-out-params";
import { RelaySocket } from "./relay-socket";
import { secretsChanged, toastSaved } from "./secrets";
import { notify } from "./settings";

/**
 * This computer's window: a plain WebSocket on loopback. A phone: the encrypted LAN socket at
 * home, or the relay's look-alike away from the computer's Wi‑Fi.
 */
type Sock = WebSocket | RelaySocket | LanSocket;
const OPEN = 1;
/** `lastHost` value meaning the relay answered last time. */
const VIA_RELAY = "relay";

export type InstallProgressMsg = Extract<ServerMessage, { type: "providers.installProgress" }>;
const installListeners = new Set<(msg: InstallProgressMsg) => void>();

/** Live install/upgrade progress from `providers.install`. */
export function onInstallProgress(fn: (msg: InstallProgressMsg) => void) {
  installListeners.add(fn);
  return () => installListeners.delete(fn);
}

export type LocalProgressMsg = Extract<ServerMessage, { type: "local.progress" }>;
const localListeners = new Set<(msg: LocalProgressMsg) => void>();
/** Local model downloads and the Ollama install. */
export function onLocalProgress(fn: (msg: LocalProgressMsg) => void) {
  localListeners.add(fn);
  return () => {
    localListeners.delete(fn);
  };
}

let ws: Sock | null = null;
let retryMs = 500;
let nextId = 0;
const loading = new Set<string>();
const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
/** Commands issued before the socket is open (e.g. Sync/Usage on refresh). */
const deferred: {
  command: Command;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}[] = [];

/**
 * The key this computer's own window shows the server on every request
 * (apps/server/src/local-key.ts): from the desktop app, or, for `bun start` in a browser, from the
 * link the server printed (`#key=…`, moved out of the address bar at once). Under `bun dev`, Vite
 * puts it in the socket URL itself.
 */
let localKey = "";
const KEY_STORE = "rig.localKey";

if (!mobile && typeof location !== "undefined") {
  const fromLink = new URLSearchParams(location.hash.slice(1)).get("key");
  if (fromLink) {
    try {
      sessionStorage.setItem(KEY_STORE, fromLink);
    } catch {}
    history.replaceState(history.state, "", location.pathname + location.search);
  }
}

async function loadLocalKey(): Promise<string> {
  if (mobile) return "";
  const fromApp = await desktop?.localKey?.().catch(() => null);
  if (fromApp) {
    localKey = fromApp;
    return localKey;
  }
  try {
    localKey = sessionStorage.getItem(KEY_STORE) ?? localKey;
  } catch {}
  return localKey;
}

async function locateServer(): Promise<string> {
  const key = await loadLocalKey();
  const res = await fetch("/__rig/server", {
    headers: key ? { "x-rig-local-key": key } : {},
    cache: "no-store",
  });
  if (res.status === 401)
    console.warn(
      "[rig] The server didn't accept this window's key. Open the link Rig printed when it started.",
    );
  if (!res.ok) throw new Error("server not running");
  const url = new URL(((await res.json()) as ServerLocation).wsUrl);
  if (key && !url.searchParams.has("key")) url.searchParams.set("key", key);
  return url.toString();
}

let retryTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * A server URL for `/__rig/…` paths: relative, with the window's key, on this computer. Phones
 * and browsers get these over their encrypted socket instead (media-src.ts): the computer's
 * HTTP routes only answer its own window.
 */
export function serverUrl(path: string): string {
  if (remote() || !localKey || !path.startsWith("/__rig/")) return path;
  return `${path}${path.includes("?") ? "&" : "?"}key=${encodeURIComponent(localKey)}`;
}

/**
 * Talking to a computer somewhere else: always on a phone or the web; on the desktop while its
 * environment menu has one of this Mac's cloud computers picked instead of this Mac.
 */
/** This window drives another computer (the phone, or a paired or cloud computer). */
export const remote = () => mobile || activeComputer() !== null;

/** Fired when apps were added, removed or signed in (the rail and App Store reload). */
export const APPS_CHANGED_EVENT = "rig:apps-changed";

/** Background retries run quietly: the store (and so the screen) only changes when this does. */
function setProblem(problem: string | null) {
  if (useComputers.getState().problem !== problem) useComputers.setState({ problem });
}

/** The relay connection kept open while the Mac is offline; it opens the moment the Mac is back. */
let doorbell: RelaySocket | null = null;

function ringDoorbell(socket: RelaySocket) {
  doorbell?.close();
  doorbell = socket;
  socket.onopen = () => {
    if (doorbell !== socket) return;
    doorbell = null;
    if (ws) return socket.close();
    attemptGen++; // whatever attempt is in flight loses to this one
    attempting = false;
    const c = activeComputer();
    if (c && c.lastHost !== VIA_RELAY) updateComputer(c.id, { lastHost: VIA_RELAY });
    setProblem(null);
    adoptSocket(socket);
  };
  socket.onclose = () => {
    if (doorbell === socket) doorbell = null;
  };
}

/**
 * Phone app: opens a socket to every address the Mac had and keeps the first that answers. The
 * relay joins the race a moment later (at once if it won last time or every address failed), so
 * at home the direct connection wins.
 */
async function openPaired(): Promise<Sock> {
  const c = activeComputer();
  if (!c) throw new Error("No computer paired");
  // Rig on the web: an https page can't open plain ws:// connections to the computer's
  // addresses, so the relay is the only way there.
  if (web && !c.relay) {
    setProblem(
      `${c.name} can't be reached from a browser yet. On it, open Rig → Settings → Mobile, turn on Reach this Mac away from Wi‑Fi, then open its browser link again.`,
    );
    throw new Error("no relay");
  }
  // On the Wi‑Fi: the end-to-end encrypted LAN socket, keyed by the pairing secret (the LAN
  // secret, or the relay secret for phones paired before 1.5). No secret or sign-in ever goes
  // over the network, so an impostor at the computer's address learns nothing.
  const lanKey = c.lan ?? c.relay?.secret;
  if (!lanKey && !c.relay) {
    setProblem(
      `Pair with ${c.name} again: on it, open Rig → Settings → Mobile and scan the code. Rig now encrypts the Wi‑Fi connection, and this phone doesn't have the keys yet.`,
    );
    throw new Error("no pairing secret");
  }
  const hosts =
    lanKey && !web
      ? [...new Set([c.lastHost, ...c.hosts].filter((h): h is string => !!h && h !== VIA_RELAY))]
      : [];
  const tries: { host: string; socket: Sock }[] = hosts.map((host) => ({
    host,
    socket: new LanSocket(host, c.port, lanKey as string),
  }));
  let relay: RelaySocket | null = null;
  let relayTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const winner = await new Promise<{ host: string; socket: Sock }>((resolve, reject) => {
      let failed = 0;
      let relayDone = !c.relay;
      const timer = setTimeout(() => reject(new Error("timeout")), 6000);
      const settleIfAllFailed = () => {
        if (failed === tries.length && relayDone) {
          clearTimeout(timer);
          reject(new Error("unreachable"));
        }
      };
      const startRelay = () => {
        clearTimeout(relayTimer);
        if (relay || !c.relay) return;
        const r = new RelaySocket(c.relay.room, c.relay.secret);
        relay = r;
        r.onopen = () => {
          clearTimeout(timer);
          resolve({ host: VIA_RELAY, socket: r });
        };
        // The Mac isn't online at the relay: nothing more to wait for there right now.
        r.onwaiting = () => {
          relayDone = true;
          settleIfAllFailed();
        };
        r.onclose = () => {
          relayDone = true;
          settleIfAllFailed();
        };
      };
      for (const t of tries) {
        t.socket.onopen = () => {
          clearTimeout(timer);
          resolve(t);
        };
        t.socket.onerror = () => {
          if (++failed === tries.length) startRelay();
          settleIfAllFailed();
        };
      }
      if (c.relay) {
        if (c.lastHost === VIA_RELAY || !tries.length) startRelay();
        else relayTimer = setTimeout(startRelay, 1500);
      }
      settleIfAllFailed();
    });
    clearTimeout(relayTimer);
    for (const t of tries) if (t.socket !== winner.socket) t.socket.close();
    if (relay && relay !== winner.socket) (relay as RelaySocket).close();
    if (winner.host !== c.lastHost) updateComputer(c.id, { lastHost: winner.host });
    setProblem(null);
    return winner.socket;
  } catch (err) {
    clearTimeout(relayTimer);
    for (const t of tries) t.socket.close();
    const r = relay as RelaySocket | null;
    // Mac offline but reachable through the relay once it's back: keep listening for it.
    if (r?.waiting) ringDoorbell(r);
    else r?.close();
    if (c.cloud) {
      // A cloud computer that's asleep: the status pill's Wake opens it on GitHub, which starts
      // it (the phone holds no GitHub token); the doorbell rings once Rig is up there.
      setProblem(
        wakingNow(c)
          ? `Waking ${c.name}. This takes about a minute.`
          : `${c.name} is asleep. Tap Wake to start it on GitHub.`,
      );
      throw err;
    }
    setProblem(
      c.relay
        ? `Can't reach ${c.name}. Check Rig is open there; it connects as soon as it's back.`
        : `Can't reach ${c.name}. Check it's on the same Wi‑Fi, Rig is open there, and Allow phones on Wi‑Fi is on in Settings → Mobile there.`,
    );
    throw err;
  }
}

/**
 * Connected: remember every address the Mac has (its Tailscale one too) and its relay keys, so
 * the phone can still reach it after leaving this Wi‑Fi.
 */
async function learnMac() {
  const c = activeComputer();
  if (!c) return;
  try {
    const status = await request<PairingStatus>({ type: "pairing.status" });
    const hosts = [...new Set([...status.hosts, ...c.hosts])].slice(0, 8);
    const r = status.relay;
    const relay = r?.enabled && r.room && r.secret ? { room: r.room, secret: r.secret } : undefined;
    const same =
      hosts.join() === c.hosts.join() &&
      relay?.room === c.relay?.room &&
      relay?.secret === c.relay?.secret;
    if (!same) updateComputer(c.id, { hosts, relay });
  } catch {
    // An older Rig on the Mac: keep what we have.
  }
  // Its cloud computers, so the phone can carry on there when this computer is off.
  if (!c.cloud)
    try {
      saveCloudComputers(
        c.id,
        await request<CloudPhoneComputer[]>({ type: "cloud.phoneComputers" }),
      );
    } catch {}
}

/**
 * Desktop, connected to this Mac: its cloud computers, for the environment menu in the header.
 * They're kept with the phone's entries format, as coming from THIS_MAC.
 */
async function learnDesktopClouds() {
  try {
    saveCloudComputers(
      THIS_MAC,
      await request<CloudPhoneComputer[]>({ type: "cloud.phoneComputers", desktop: true }),
    );
  } catch {
    // An older server or no cloud set up: no menu.
  }
}

/** Drops the connection and connects again (after pairing or switching Macs). */
export function reconnect() {
  clearTimeout(retryTimer);
  retryMs = 500;
  phoneRetry = 0;
  attempting = false;
  attemptGen++; // an attempt still in flight (e.g. to the Mac before a switch) is dropped
  const old = ws;
  ws = null;
  old?.close();
  doorbell?.close();
  doorbell = null;
  rejectInflight("Disconnected from Rig server");
  set({ status: "disconnected", streaming: {}, thinking: {} });
  void connect();
}

function rejectInflight(message: string) {
  for (const p of pending.values()) p.reject(new Error(message));
  pending.clear();
  for (const d of deferred.splice(0)) d.reject(new Error(message));
}

function sendCommand(command: Command, resolve: (v: unknown) => void, reject: (e: Error) => void) {
  const socket = ws;
  if (!socket || socket.readyState !== OPEN) {
    deferred.push({ command, resolve, reject });
    return;
  }
  const id = String(++nextId);
  pending.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, command }));
}

function flushDeferred() {
  if (!ws || ws.readyState !== OPEN || !deferred.length) return;
  const batch = deferred.splice(0);
  for (const d of batch) sendCommand(d.command, d.resolve, d.reject);
}

/**
 * Connects to the server. `quiet` (the phone's background retries) leaves the status as it is
 * until a connection works, so an offline phone doesn't redraw on every attempt.
 */
export async function connect(quiet = false) {
  clearTimeout(retryTimer);
  if (mobile && !activeComputer()) {
    // Nothing to connect to until a Mac is paired; the app stays usable offline.
    rejectInflight("Not connected to a computer");
    if (get().status !== "disconnected") set({ status: "disconnected" });
    return;
  }
  if (attempting) return;
  if (!quiet && get().status !== "connected") set({ status: "connecting" });
  attempting = true;
  const gen = attemptGen;
  let socket: Sock;
  try {
    socket = remote() ? await openPaired() : new WebSocket(await locateServer());
  } catch {
    if (gen !== attemptGen) return;
    attempting = false;
    return scheduleReconnect();
  }
  if (gen !== attemptGen) {
    socket.close();
    return;
  }
  attempting = false;
  if (ws && ws !== socket) {
    socket.close(); // another attempt won
    return;
  }
  adoptSocket(socket);
}

/**
 * Phone app: a computer that was shut down or went to sleep doesn't close its connection, it just
 * stops answering, and anything sent waits forever. So the phone pings it when it's been quiet and
 * drops the connection when nothing comes back, which puts the app in offline mode (messages go
 * to the outbox and are sent once the computer is back).
 */
const QUIET_MS = 8_000;
const DEAD_MS = 20_000;
let watchdog: ReturnType<typeof setInterval> | undefined;
let lastHeard = 0;

function watch(socket: Sock, drop: () => void) {
  clearInterval(watchdog);
  if (!remote()) return;
  lastHeard = Date.now();
  let lastTick = Date.now();
  let pinged = 0;
  watchdog = setInterval(() => {
    if (ws !== socket) return clearInterval(watchdog);
    const now = Date.now();
    // Back from the background (timers were paused): give it a fresh ping before judging.
    if (now - lastTick > QUIET_MS * 2) lastHeard = Math.max(lastHeard, now - QUIET_MS);
    lastTick = now;
    if (now - lastHeard > DEAD_MS) {
      clearInterval(watchdog);
      return drop();
    }
    if (now - lastHeard > QUIET_MS && now - pinged > QUIET_MS && socket.readyState === OPEN) {
      pinged = now;
      // Any answer counts, even an older Rig's "unknown command".
      sendCommand(
        { type: "ping" },
        () => {},
        () => {},
      );
    }
  }, 2_000);
}

/** Makes `socket` the connection: wires its events and sends what was waiting. */
function adoptSocket(socket: Sock) {
  ws = socket;
  // Phones (relay or LAN) get the computer's files over the encrypted socket.
  const relayed = socket instanceof RelaySocket || socket instanceof LanSocket;
  if (useRelayed.getState().on !== relayed) useRelayed.setState({ on: relayed });
  doorbell?.close();
  doorbell = null;
  const opened = () => {
    if (ws !== socket) return;
    wakeDone();
    flushDeferred();
    if (mobile) void learnMac();
    else if (!activeComputer()) void learnDesktopClouds();
  };
  socket.onopen = opened;
  socket.onerror = null;
  if (socket.readyState === OPEN) opened();
  socket.onmessage = (e: { data: unknown }) => {
    if (ws !== socket) return;
    lastHeard = Date.now();
    onMessage(JSON.parse(String(e.data)) as ServerMessage);
  };
  const lost = () => {
    if (ws !== socket) return;
    ws = null;
    clearInterval(watchdog);
    rejectInflight("Disconnected from Rig server");
    queued.clear();
    set({ status: "disconnected", streaming: {}, thinking: {} });
    phoneRetry = 0;
    scheduleReconnect();
  };
  socket.onclose = lost;
  // Stopped answering: close it, but don't wait for a close the computer will never send.
  watch(socket, () => {
    lost();
    socket.close();
  });
}

type TerminalMessage = Extract<ServerMessage, { type: "terminal.output" | "terminal.exit" }>;
const terminalListeners = new Map<string, Set<(msg: TerminalMessage) => void>>();

/** Output and exit of one terminal. Returns the unsubscribe function. */
export function onTerminal(id: string, fn: (msg: TerminalMessage) => void) {
  const set = terminalListeners.get(id) ?? new Set();
  set.add(fn);
  terminalListeners.set(id, set);
  return () => {
    set.delete(fn);
    if (!set.size) terminalListeners.delete(id);
  };
}

/**
 * Deltas arrive many times per frame. They're queued and applied once per frame, so a long reply
 * re-renders at most 60 times a second instead of once per token.
 */
const queued = new Map<string, { text: string; thinking: string }>();
let flushScheduled = false;

function queueDelta(threadId: string, text: string, reasoning: boolean) {
  const q = queued.get(threadId) ?? { text: "", thinking: "" };
  if (reasoning) q.thinking += text;
  else q.text += text;
  queued.set(threadId, q);
  if (flushScheduled) return;
  flushScheduled = true;
  // rAF pauses in a hidden window; the timeout keeps text flowing there too.
  const flush = () => {
    if (!flushScheduled) return;
    flushScheduled = false;
    clearTimeout(timer);
    if (!queued.size) return;
    const batch = [...queued];
    queued.clear();
    set((s) => {
      const streaming = { ...s.streaming };
      const thinking = { ...s.thinking };
      for (const [id, q] of batch) {
        if (q.text) {
          streaming[id] = (streaming[id] ?? "") + q.text;
          thinking[id] = ""; // the answer started
        }
        if (q.thinking) thinking[id] = (thinking[id] ?? "") + q.thinking;
      }
      return { streaming, thinking };
    });
  };
  const timer = setTimeout(flush, 50);
  requestAnimationFrame(flush);
}

/** A system notification when a turn ends or waits for approval while Rig is in the background. */
function notifyAbout(e: ThreadEvent) {
  const thread = get().threads[e.threadId];
  if (!thread) return;
  const agent = get().providers.find((p) => p.id === thread.provider)?.name ?? "The agent";
  let body: string;
  if (e.type === "approval.requested")
    body = `${agent} needs your approval: ${e.title ?? e.toolName}`;
  else if (e.type === "turn.completed")
    body =
      e.outcome === "success"
        ? `${agent} finished.`
        : e.outcome === "error"
          ? `${agent} stopped with an error.`
          : `${agent} was stopped.`;
  else return;
  void notify(thread.title, body, () => selectThread(thread.id));
}

/**
 * Phone retry schedule: a few quick tries after a drop, then every 30 s, then every minute. The
 * app also tries at once when it comes back to the front or the network changes (see
 * installPhoneReconnect), and not at all while it's in the background.
 */
const PHONE_RETRY_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let phoneRetry = 0;
let attempting = false;
let attemptGen = 0;

function scheduleReconnect() {
  clearTimeout(retryTimer);
  if (mobile) {
    // Offline on a phone: commands waiting for the socket get the offline answer instead.
    for (const d of deferred.splice(0)) offlineRequest(d.command).then(d.resolve, d.reject);
    if (get().status !== "disconnected") set({ status: "disconnected" });
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    const ms = PHONE_RETRY_MS[Math.min(phoneRetry++, PHONE_RETRY_MS.length - 1)] as number;
    retryTimer = setTimeout(() => void connect(true), ms);
    return;
  }
  if (get().status !== "connecting") set({ status: "disconnected" });
  retryTimer = setTimeout(connect, retryMs);
  retryMs = Math.min(retryMs * 2, 5000);
}

/** Phone app: try right away when the app is back in front or the network comes back. */
export function installPhoneReconnect() {
  if (!mobile) return;
  const now = () => {
    if (get().status === "connected" || ws) return;
    phoneRetry = 0;
    void connect(true);
  };
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") now();
    else clearTimeout(retryTimer);
  });
  window.addEventListener("online", now);
  return now;
}

/** Commands that are someone working, not just looking: they keep the phone where it is. */
const WORK =
  /^(turn\.(send|interrupt)|approval\.respond|terminal\.(open|input)|thread\.(create|branch|handoff|freshStart)|git\.(commit|push|createPr|mergeIntoBase|updateFromBase|abortMerge)|github\.(mergePr|closePr|publish))$/;

export function request<T = unknown>(command: Command): Promise<T> {
  if (WORK.test(command.type)) noteWork();
  // Phone app with no Mac reachable: answer from what's saved on the phone.
  if (mobile && get().status === "disconnected" && (!ws || ws.readyState !== OPEN))
    return offlineRequest(command) as Promise<T>;
  return new Promise<T>((resolve, reject) => {
    sendCommand(command, resolve as (v: unknown) => void, reject);
  });
}

/** Like request(), but shows failures as a toast instead of throwing. */
export async function run<T = unknown>(command: Command): Promise<T | undefined> {
  try {
    return await request<T>(command);
  } catch (e) {
    showToast((e as Error).message);
    return undefined;
  }
}

/** Highest seq N such that events 1..N are all present. */
function contiguousSeq(list: ThreadEvent[]): number {
  let n = 0;
  for (const e of list) {
    if (e.seq !== n + 1) break;
    n = e.seq;
  }
  return n;
}

export async function loadThread(threadId: string) {
  const known = get().events[threadId];
  const afterSeq = known ? contiguousSeq(known) : 0;
  if (!known) set((s) => ({ events: { ...s.events, [threadId]: [] } }));
  loading.add(threadId);
  try {
    const events = await request<ThreadEvent[]>({ type: "thread.history", threadId, afterSeq });
    set((s) => ({
      events: { ...s.events, [threadId]: mergeEvents(s.events[threadId] ?? [], events) },
    }));
  } catch {
    // will retry on reconnect
  } finally {
    loading.delete(threadId);
  }
}

/** Pull persisted thread groups after connect / snapshot. */
export async function refreshThreadGroups() {
  try {
    const result = await request<ThreadGroupsListResult>({ type: "threadGroups.list" });
    set({ threadGroups: result.groups });
    const selected = get().selectedGroupId;
    if (selected && !result.groups.some((g) => g.id === selected)) {
      set({ selectedGroupId: null });
    }
    // Detached windows deep-link via ?threadId= / ?groupId= once groups are known.
    if (bootPopOutParams()?.popout) applyPopOutSelection();
  } catch {
    // Groups are optional chrome; ignore until the next snapshot.
  }
}

function onMessage(msg: ServerMessage) {
  switch (msg.type) {
    case "snapshot": {
      retryMs = 500;
      // Desktop on this Mac: cloud computers' state and any work of theirs to bring back.
      if (!remote())
        void request<CloudStatus>({ type: "cloud.status" })
          .then((cloud) => set({ cloud }))
          .catch(() => {});
      set({
        status: "connected",
        server: msg.server,
        providers: msg.providers,
        projects: Object.fromEntries(msg.projects.map((p) => [p.id, p])),
        threads: {
          ...(mobile ? draftsOf(get().threads) : {}),
          ...Object.fromEntries(msg.threads.map((t) => [t.id, t])),
        },
      });
      // Drop cached events for deleted threads; catch up on the rest.
      const { events, selectedThreadId, threads } = get();
      const kept = Object.fromEntries(Object.entries(events).filter(([id]) => threads[id]));
      set({ events: kept });
      for (const id of Object.keys(kept)) if (!isDraftId(id)) void loadThread(id);
      if (selectedThreadId && !threads[selectedThreadId]) set({ selectedThreadId: null });
      if (mobile) void syncDrafts();
      for (const id of Object.keys(get().queued)) drainQueue(id);
      void refreshThreadGroups();
      // Prefer query deep-link over the last locally selected thread in pop-out windows.
      if (bootPopOutParams()?.popout) applyPopOutSelection();
      return;
    }
    case "secrets.changed":
      secretsChanged();
      return;
    case "apps.changed":
      window.dispatchEvent(new Event(APPS_CHANGED_EVENT));
      return;
    case "threadGroups.updated":
      set({ threadGroups: msg.groups });
      if (bootPopOutParams()?.popout) applyPopOutSelection();
      return;
    case "project.upserted":
      set((s) => ({ projects: { ...s.projects, [msg.project.id]: msg.project } }));
      return;
    case "project.removed":
      set((s) => {
        const { [msg.projectId]: _, ...projects } = s.projects;
        return { projects };
      });
      return;
    case "thread.upserted":
      set((s) => ({ threads: { ...s.threads, [msg.thread.id]: msg.thread } }));
      if (msg.thread.status !== "running") drainQueue(msg.thread.id);
      return;
    case "thread.removed":
      moveComposerDraft(msg.threadId, null);
      set((s) => {
        const { [msg.threadId]: _, ...threads } = s.threads;
        const { [msg.threadId]: __, ...events } = s.events;
        const { [msg.threadId]: ___, ...queued } = s.queued;
        return {
          threads,
          events,
          queued,
          selectedThreadId: s.selectedThreadId === msg.threadId ? null : s.selectedThreadId,
        };
      });
      return;
    case "event": {
      const { threadId, type, seq } = msg.event;
      const clearsStream =
        type === "assistant.text" ||
        type === "tool.call" ||
        type === "reasoning.text" ||
        type === "turn.completed";
      // The finished event carries the full text, so queued deltas for it are stale.
      if (clearsStream) queued.delete(threadId);
      set((s) => {
        const known = s.events[threadId];
        const streaming = clearsStream ? { ...s.streaming, [threadId]: "" } : s.streaming;
        const thinking = clearsStream ? { ...s.thinking, [threadId]: "" } : s.thinking;
        if (!known) return { streaming, thinking }; // not opened yet; loaded on demand
        return {
          streaming,
          thinking,
          events: { ...s.events, [threadId]: mergeEvents(known, [msg.event]) },
        };
      });
      if (type === "turn.completed" || type === "approval.requested") notifyAbout(msg.event);
      // Keys taken out of a message just now (not when a thread's history loads).
      if (msg.event.type === "notice" && msg.event.secrets?.length) toastSaved(msg.event.secrets);
      if (
        type === "turn.completed" &&
        msg.event.type === "turn.completed" &&
        msg.event.outcome === "error" &&
        typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.hasFocus()
      ) {
        const line = (msg.event.message ?? "Turn failed").split("\n")[0]?.trim();
        if (line) showToast(line, "error");
      }
      const list = get().events[threadId];
      // A gap means we missed something (e.g. during a reconnect): fetch it.
      // Sorted unique seqs ending at n with n entries have no gap; only scan the list otherwise.
      const whole = !!list && list[list.length - 1]?.seq === list.length;
      if (list && !whole && contiguousSeq(list) < seq && !loading.has(threadId))
        void loadThread(threadId);
      return;
    }
    case "providers": {
      const prev = get().providers;
      set({ providers: msg.providers });
      // Surface a sign-out that happened in the background (expired token, revoked login).
      for (const next of msg.providers) {
        if (!next.supported || next.ready || next.signedIn !== false) continue;
        const before = prev.find((p) => p.id === next.id);
        if (!before?.ready && before?.signedIn !== true) continue;
        showToast(
          `${next.name} is no longer signed in${next.fix ? `. Run: ${next.fix}` : "."}`,
          "error",
        );
      }
      return;
    }
    case "cloud":
      set({ cloud: msg.status });
      return;
    case "providers.installProgress":
      for (const fn of installListeners) fn(msg);
      return;
    case "local.progress":
      for (const fn of localListeners) fn(msg);
      return;
    case "delta":
      queueDelta(msg.threadId, msg.text, msg.reasoning === true);
      return;
    case "terminal.output":
    case "terminal.exit":
      for (const fn of terminalListeners.get(msg.id) ?? []) fn(msg);
      return;
    case "ack": {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(Object.assign(new Error(msg.error), { code: msg.code }));
      return;
    }
  }
}
