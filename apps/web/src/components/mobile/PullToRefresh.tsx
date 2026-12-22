import { RefreshCw } from "lucide-react";
import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { activeComputer } from "../../lib/computers";
import { reconnect } from "../../lib/connection";
import { mobile } from "../../lib/native";
import { get } from "../../store";

// ---------- What a pull does ----------

let generation = 0;
const listeners = new Set<() => void>();

/** Bumps after every refresh; pages keyed on it load their data again. */
export function useRefreshKey(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => generation,
  );
}

/**
 * Connects to the computer again (a fresh copy of projects and threads) and reloads the page
 * that's open. Settles once connected, or after a few seconds if the computer can't be reached.
 */
export function refreshApp(): Promise<void> {
  // Phone with no computer paired: nothing to connect to, just reload the page.
  const offline = mobile && !activeComputer();
  if (!offline) reconnect();
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      if (offline || get().status === "connected" || Date.now() - started > 8000) {
        generation++;
        for (const fn of listeners) fn();
        resolve();
      } else setTimeout(tick, 150);
    };
    setTimeout(tick, 150);
  });
}

/** How far to pull (after damping) before letting go refreshes. */
const TRIGGER = 64;
const MAX = 96;

/** Things you drag or type in, where a downward drag must stay theirs. */
const SKIP = "textarea, input, select, [contenteditable='true'], .xterm, [data-no-pull]";

/** True when every scrolling box between the touch and the container is at its top. */
function atTop(target: Element, container: Element): boolean {
  for (
    let el: Element | null = target;
    el && el !== container.parentElement;
    el = el.parentElement
  ) {
    if (el.scrollTop > 0) return false;
  }
  return true;
}

/**
 * Phone app: pull down from the top of a page to refresh it. Shows a round indicator that follows
 * the finger; letting go past the trigger runs `onRefresh` and spins until it settles.
 */
export function usePullToRefresh(
  ref: RefObject<HTMLElement | null>,
  onRefresh: () => Promise<unknown>,
  enabled = true,
) {
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refreshRef = useRef(onRefresh);
  refreshRef.current = onRefresh;
  const busy = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    let start: { x: number; y: number } | null = null;
    let pulling = false;
    let distance = 0;

    const reset = () => {
      start = null;
      pulling = false;
      distance = 0;
    };
    const onStart = (e: TouchEvent) => {
      reset();
      const t = e.touches[0];
      const target = e.target as Element | null;
      if (busy.current || e.touches.length !== 1 || !t || !target) return;
      if (target.closest(SKIP) || !atTop(target, el)) return;
      start = { x: t.clientX, y: t.clientY };
    };
    const onMove = (e: TouchEvent) => {
      const t = e.touches[0];
      if (!start || !t) return;
      const dx = t.clientX - start.x;
      const dy = t.clientY - start.y;
      if (!pulling) {
        // Sideways or upward first: a swipe or a scroll, not a pull.
        if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy)) return reset();
        if (dy < -4) return reset();
        if (dy < 10) return;
        if (!atTop(e.target as Element, el)) return reset();
        pulling = true;
      }
      e.preventDefault();
      distance = Math.max(0, Math.min(MAX, (dy - 10) * 0.5));
      setPull(distance);
    };
    const onEnd = () => {
      const go = pulling && distance >= TRIGGER;
      reset();
      setPull(0);
      if (!go) return;
      busy.current = true;
      setRefreshing(true);
      const minimum = new Promise((r) => setTimeout(r, 600));
      void Promise.allSettled([refreshRef.current(), minimum]).then(() => {
        busy.current = false;
        setRefreshing(false);
      });
    };

    el.addEventListener("touchstart", onStart, { passive: true });
    el.addEventListener("touchmove", onMove, { passive: false });
    el.addEventListener("touchend", onEnd);
    el.addEventListener("touchcancel", onEnd);
    return () => {
      el.removeEventListener("touchstart", onStart);
      el.removeEventListener("touchmove", onMove);
      el.removeEventListener("touchend", onEnd);
      el.removeEventListener("touchcancel", onEnd);
    };
  }, [ref, enabled]);

  return { pull, refreshing };
}

/** The round indicator for usePullToRefresh, placed at the top of a relative container. */
export function PullIndicator({ pull, refreshing }: { pull: number; refreshing: boolean }) {
  if (!pull && !refreshing) return null;
  const y = refreshing ? TRIGGER * 0.75 : pull * 0.75;
  const ready = pull >= TRIGGER;
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 z-40 flex justify-center"
      style={{
        transform: `translateY(${y - 40}px)`,
        transition: pull ? undefined : "transform 200ms ease-out",
      }}
    >
      <div
        className={cn(
          "flex size-9 items-center justify-center rounded-full border bg-popover text-muted-foreground shadow-md",
          (ready || refreshing) && "text-foreground",
        )}
        style={{ opacity: refreshing ? 1 : Math.min(1, pull / TRIGGER) }}
      >
        <RefreshCw
          className={cn("size-4", refreshing && "animate-spin")}
          style={refreshing ? undefined : { transform: `rotate(${(pull / TRIGGER) * 270}deg)` }}
        />
      </div>
    </div>
  );
}
