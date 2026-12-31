/** Persisted sidebar chrome: open/closed and pixel width. */

export const SIDEBAR_MIN = 250;
export const SIDEBAR_MAX = 560;
export const SIDEBAR_DEFAULT = 280;
export const SIDEBAR_TOGGLE_EVENT = "rig:toggle-sidebar";

const WIDTH_KEY = "rig.sidebarWidth";
const OPEN_KEY = "rig.sidebarOpen";

export function clampSidebarWidth(width: number) {
  return Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, Math.round(width)));
}

export function readSidebarWidth() {
  try {
    const saved = localStorage.getItem(WIDTH_KEY);
    const n = Number(saved);
    // Prior shipped defaults — migrate to the current one.
    const priorDefaults = [256, 300, 340, 400, 440, 500];
    if (saved && Number.isFinite(n) && n > 0 && !priorDefaults.includes(n))
      return clampSidebarWidth(n);
  } catch {
    /* ignore */
  }
  writeSidebarWidth(SIDEBAR_DEFAULT);
  return SIDEBAR_DEFAULT;
}

export function writeSidebarWidth(width: number) {
  try {
    localStorage.setItem(WIDTH_KEY, String(clampSidebarWidth(width)));
  } catch {
    /* ignore */
  }
}

export function readSidebarOpen() {
  try {
    const v = localStorage.getItem(OPEN_KEY);
    if (v === "0" || v === "false") return false;
  } catch {
    /* ignore */
  }
  return true;
}

export function writeSidebarOpen(open: boolean) {
  try {
    localStorage.setItem(OPEN_KEY, open ? "1" : "0");
  } catch {
    /* ignore */
  }
}

export function toggleSidebar() {
  window.dispatchEvent(new Event(SIDEBAR_TOGGLE_EVENT));
}

/** Threads and projects untouched this long are "stale" and tucked away in the sidebar. */
export const STALE_MS = 7 * 24 * 60 * 60 * 1000;

const COLLAPSED_KEY = "rig.collapsedProjects";

export function readCollapsedProjects(): Set<string> {
  try {
    const ids = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? "[]");
    if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === "string"));
  } catch {
    /* ignore */
  }
  return new Set();
}

export function writeCollapsedProject(id: string, collapsed: boolean) {
  const ids = readCollapsedProjects();
  if (collapsed) ids.add(id);
  else ids.delete(id);
  try {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...ids]));
  } catch {
    /* ignore */
  }
}
