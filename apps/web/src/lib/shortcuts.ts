import { get, selectThread, set } from "../store";
import { request } from "./connection";
import { createThread } from "./providers";
import { setSetting, settings } from "./settings";
import { toggleSidebar } from "./sidebar-layout";

const isMac = navigator.platform.startsWith("Mac");
const mod = isMac ? "⌘" : "Ctrl";

/**
 * True when the key event carries Rig's shortcut modifier: ⌘ on a Mac, where Ctrl+N, Ctrl+K,
 * Ctrl+B and the like are text editing keys, and Ctrl elsewhere. Ctrl keys typed in the built-in
 * terminal belong to the shell (Ctrl+F, Ctrl+L, Ctrl+U…), so they're never shortcuts.
 */
export function shortcutMod(e: KeyboardEvent): boolean {
  if (isMac) return e.metaKey && !e.ctrlKey;
  return e.ctrlKey && !e.metaKey && !inTerminal(e);
}

/** The event comes from inside the built-in terminal (xterm.js). */
export function inTerminal(e: Event): boolean {
  return e.target instanceof Element && !!e.target.closest(".xterm");
}

/** Custom events for thread-scoped actions (listeners live in ThreadView / Composer / GitHubSection). */
export const FOCUS_COMPOSER_EVENT = "rig:focus-composer";
/** Prefill the composer textarea (`detail.text`). */
export const PREFILL_COMPOSER_EVENT = "rig:prefill-composer";
export function prefillComposer(text: string) {
  window.dispatchEvent(new CustomEvent(PREFILL_COMPOSER_EVENT, { detail: { text } }));
  window.dispatchEvent(new Event(FOCUS_COMPOSER_EVENT));
}
export const TOGGLE_CHANGES_EVENT = "rig:toggle-changes";
/** Open Changes if needed, then run Ship (see `SHIP_NOW_EVENT` / `armShipNow`). */
export const SHIP_EVENT = "rig:ship";
/** Fired when Changes is already open so GitHubSection can run Ship immediately. */
export const SHIP_NOW_EVENT = "rig:ship-now";

/** When Changes was closed, arm this so GitHubSection ships once it mounts with repo status. */
let pendingShip = false;
export function armShipNow() {
  pendingShip = true;
}
export function takeShipNow() {
  if (!pendingShip) return false;
  pendingShip = false;
  return true;
}

/** Shown in Settings. ⌘K (search) is handled by the sidebar. */
export const SHORTCUTS = [
  { label: "Command palette", keys: [mod, "⇧", "P"] },
  { label: "Search threads", keys: [mod, "K"] },
  { label: "Find in thread", keys: [mod, "F"] },
  { label: "Focus composer", keys: [mod, "L"] },
  { label: "Show or hide sidebar", keys: [mod, "B"] },
  { label: "New thread in this project", keys: [mod, "N"] },
  { label: "Stop the agent", keys: [mod, "."] },
  { label: "Show or hide the terminal", keys: [mod, "J"] },
  { label: "Show or hide Changes", keys: [mod, "⇧", "E"] },
  { label: "Ship (commit / push / PR)", keys: [mod, "⇧", "↩"] },
  { label: "Agents", keys: [mod, "⇧", "A"] },
  { label: "Sync", keys: [mod, "⇧", "S"] },
  { label: "Usage", keys: [mod, "U"] },
  { label: "Settings", keys: [mod, ","] },
  { label: "Previous or next thread", keys: [mod, "⇧", "[ ]"] },
];

/** Threads in sidebar order: projects by creation, newest thread first within each. */
function threadOrder() {
  const { projects, threads } = get();
  return Object.values(projects)
    .sort((a, b) => a.createdAt - b.createdAt)
    .flatMap((p) =>
      Object.values(threads)
        .filter((t) => t.projectId === p.id && !t.archivedAt)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    );
}

function toggleView(
  view:
    | "agents"
    | "skills"
    | "sync"
    | "usage"
    | "models"
    | "activity"
    | "cleanup"
    | "news"
    | "settings",
) {
  const current = get().view;
  set({ view: current === view ? "thread" : view });
}

export function installShortcuts() {
  window.addEventListener("keydown", (e) => {
    if (!shortcutMod(e) || e.altKey) return;
    const { selectedThreadId, threads, providers } = get();
    const thread = selectedThreadId ? threads[selectedThreadId] : undefined;
    const key = e.key.toLowerCase();
    if (key === "b" && !e.shiftKey) {
      e.preventDefault();
      toggleSidebar();
    } else if (key === "n" && !e.shiftKey) {
      const projectId = thread?.projectId ?? Object.keys(get().projects)[0];
      if (!projectId) return;
      e.preventDefault();
      void createThread(projectId, providers).then((t) => t && selectThread(t.id));
    } else if (key === "." && thread?.status === "running") {
      e.preventDefault();
      void request({ type: "turn.interrupt", threadId: thread.id });
    } else if (key === "l" && !e.shiftKey) {
      e.preventDefault();
      window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT));
    } else if (key === "e" && e.shiftKey) {
      e.preventDefault();
      window.dispatchEvent(new CustomEvent(TOGGLE_CHANGES_EVENT));
    } else if (e.key === "Enter" && e.shiftKey) {
      e.preventDefault();
      window.dispatchEvent(new CustomEvent(SHIP_EVENT));
    } else if (key === "a" && e.shiftKey) {
      e.preventDefault();
      toggleView("agents");
    } else if (key === "s" && e.shiftKey) {
      e.preventDefault();
      toggleView("sync");
    } else if (key === "u" && !e.shiftKey) {
      e.preventDefault();
      toggleView("usage");
    } else if (key === "f" && e.shiftKey) {
      e.preventDefault();
      setSetting("focus", !settings().focus);
    } else if (key === "," && !e.shiftKey) {
      e.preventDefault();
      toggleView("settings");
    } else if (e.shiftKey && (e.code === "BracketLeft" || e.code === "BracketRight")) {
      const order = threadOrder();
      if (!order.length) return;
      e.preventDefault();
      const at = order.findIndex((t) => t.id === selectedThreadId);
      const step = e.code === "BracketRight" ? 1 : -1;
      const next = order[(at + step + order.length) % order.length];
      if (next) selectThread(next.id);
    }
  });
}
