import { ChevronLeft, ChevronRight, FolderOpen, X } from "lucide-react";
import {
  createContext,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { cn } from "@/lib/utils";
import type { MediaItem } from "../lib/media";
import { mediaBasename } from "../lib/media";
import { openLocalPath } from "../lib/pathify";
import { ServerImg } from "./ServerImg";

type GalleryApi = {
  items: MediaItem[];
  open: (id: string) => void;
  markFailed: (id: string) => void;
};

const GalleryContext = createContext<GalleryApi>({
  items: [],
  open: () => {},
  markFailed: () => {},
});

export function useMediaGallery() {
  return useContext(GalleryContext);
}

export function MediaGalleryProvider({
  items,
  children,
}: {
  items: MediaItem[];
  children: ReactNode;
}) {
  // The open picture is kept by id, so a picture elsewhere failing to load (and leaving the list)
  // doesn't shift the preview onto a different one.
  const [openId, setOpenId] = useState<string | null>(null);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());
  /** Where the open picture was, to land on its neighbour if it leaves the list. */
  const lastIndex = useRef(0);

  const visible = useMemo(() => items.filter((i) => !failed.has(i.id)), [items, failed]);
  let index: number | null = null;
  if (openId !== null && visible.length) {
    const i = visible.findIndex((x) => x.id === openId);
    index = i >= 0 ? i : Math.min(lastIndex.current, visible.length - 1);
    lastIndex.current = index;
  }
  const setIndex = useCallback(
    (i: number) => {
      const item = visible[i];
      if (item) setOpenId(item.id);
    },
    [visible],
  );

  const markFailed = useCallback((id: string) => {
    setFailed((prev) => {
      if (prev.has(id)) return prev;
      return new Set(prev).add(id);
    });
  }, []);

  // Every picture failed: close, so the preview doesn't come back if more arrive later.
  useEffect(() => {
    if (openId !== null && !visible.length) setOpenId(null);
  }, [openId, visible.length]);

  const open = useCallback(
    (id: string) => {
      if (visible.some((x) => x.id === id)) setOpenId(id);
    },
    [visible],
  );

  const api = useMemo(() => ({ items: visible, open, markFailed }), [visible, open, markFailed]);

  return (
    <GalleryContext.Provider value={api}>
      {children}
      {index !== null && visible[index] && (
        <MediaLightbox
          items={visible}
          index={index}
          onIndex={setIndex}
          onClose={() => setOpenId(null)}
          onFailed={markFailed}
        />
      )}
    </GalleryContext.Provider>
  );
}

/** Images that didn't load this session. */
const failedMedia = new Set<string>();

/** 3-column equal tiles; click opens the thread lightbox. */
export function MediaGrid({ items, className }: { items: MediaItem[]; className?: string }) {
  const { open, markFailed } = useMediaGallery();
  // Leave out what failed before, so a row remounted by the virtual list keeps its height
  // (a tile vanishing after mount moves the scroll position).
  const shown = items.filter((i) => !failedMedia.has(i.url));
  if (!shown.length) return null;
  return (
    <div className={cn("mt-2 grid grid-cols-3 gap-2", className)}>
      {shown.map((item) => (
        <MediaTile key={item.id} item={item} onOpen={open} onFailed={markFailed} />
      ))}
    </div>
  );
}

function MediaTile({
  item,
  onOpen,
  onFailed,
}: {
  item: MediaItem;
  onOpen: (id: string) => void;
  onFailed: (id: string) => void;
}) {
  const [dead, setDead] = useState(false);
  if (dead) return null;
  const name = mediaBasename(item.label);
  const reveal = item.revealPath;
  return (
    <div className="group/tile flex min-w-0 flex-col gap-1">
      <button
        type="button"
        title={name}
        className="aspect-square w-full overflow-hidden rounded-md bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        onClick={() => onOpen(item.id)}
      >
        <ServerImg
          src={item.url}
          alt={name}
          className="size-full bg-background object-contain"
          onError={() => {
            failedMedia.add(item.url);
            setDead(true);
            onFailed(item.id);
          }}
        />
      </button>
      {reveal ? (
        <button
          type="button"
          title={`Open ${reveal} in Finder`}
          className="inline-flex max-w-full items-center gap-1 self-start text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover/tile:opacity-100 hover:text-sky-400 focus-visible:opacity-100"
          onClick={(e) => {
            e.stopPropagation();
            void openLocalPath(reveal);
          }}
        >
          <FolderOpen className="size-3 shrink-0" />
          <span className="truncate">{name}</span>
        </button>
      ) : (
        <span className="inline-flex max-w-full items-center gap-1 text-[11px] text-muted-foreground opacity-0 transition-opacity group-hover/tile:opacity-100">
          <FolderOpen className="size-3 shrink-0 opacity-50" />
          <span className="truncate">{name}</span>
        </span>
      )}
    </div>
  );
}

/** How far a downward swipe must go to close the preview, and how fast a flick may be instead. */
const SWIPE_CLOSE_PX = 110;
const FLICK_CLOSE_PX_PER_MS = 0.6;
/** Movement before a touch counts as a swipe, and its direction is decided. */
const SLOP_PX = 8;
/** A sideways swipe turns the page past this share of the width, or when flicked this fast. */
const PAGE_SHARE = 0.22;
const FLICK_PAGE_PX_PER_MS = 0.35;
/** Page turn: an ease-out that starts at the finger's speed, like a native photo viewer. */
const PAGE_EASE = "cubic-bezier(0.22, 0.61, 0.36, 1)";

/** Preview buttons: solid theme colors with a border and shadow, visible over light or dark images. */
const LIGHTBOX_BUTTON =
  "grid place-items-center rounded-full border bg-background/90 text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

type Gesture = {
  id: number;
  x: number;
  y: number;
  t: number;
  /** Decided once the finger has moved SLOP_PX: sideways pages, down closes. */
  axis: "x" | "down" | null;
  /** Where the track was when the finger went down (mid-turn, it caught the picture there). */
  base: number;
  /** Recent points, for the release speed. */
  trail: { x: number; y: number; t: number }[];
};

function MediaLightbox({
  items,
  index,
  onIndex,
  onClose,
  onFailed,
}: {
  items: MediaItem[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
  onFailed: (id: string) => void;
}) {
  const total = items.length;
  const current = items[index];
  // With three or more pictures the ends wrap around; with two, each end just resists.
  const loop = total > 2;
  /** Where picture i sits relative to the open one: -1 left, 0 centre, 1 right (else hidden). */
  const offsetOf = (i: number) => {
    let d = i - index;
    if (loop) {
      if (d > total / 2) d -= total;
      if (d < -total / 2) d += total;
    }
    return d;
  };
  const canGoFrom = (from: number, dir: 1 | -1) => loop || (from + dir >= 0 && from + dir < total);
  const canGo = (dir: 1 | -1) => canGoFrom(index, dir);

  // Pictures start loading two turns ahead, in the same render as the turn, so the next one is
  // usually ready before it slides in. They stay mounted so going back doesn't load them again.
  // Kept by id: the list can change while the preview is open.
  const near = useRef(new Set<string>()).current;
  for (let d = -2; d <= 2; d++) {
    const item = items[loop ? (index + d + total) % total : index + d];
    if (item) near.add(item.id);
  }
  // The latest picture, for a turn that finishes after this render's closures went stale.
  const indexRef = useRef(index);
  indexRef.current = index;

  // Everything during a gesture is written straight to styles, so it tracks the finger at full
  // frame rate without re-rendering React.
  const stageRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const gesture = useRef<Gesture | null>(null);
  const moved = useRef(false);
  /** A page turn in flight: finished early if a new swipe starts. */
  const turning = useRef<{ timer: number; from: number; dir: 1 | -1 } | null>(null);

  const setTrack = (px: number, ms = 0) => {
    const track = trackRef.current;
    if (!track) return;
    track.style.transition = ms ? `transform ${ms}ms ${PAGE_EASE}` : "none";
    track.style.transform = px ? `translate3d(${px}px,0,0)` : "";
  };
  const setPull = (dy: number, animate: boolean) => {
    const stage = stageRef.current;
    const backdrop = backdropRef.current;
    const transition = animate ? "transform 220ms ease-out, opacity 220ms ease-out" : "none";
    if (stage) {
      stage.style.transition = transition;
      stage.style.transform = dy
        ? `translate3d(0,${dy}px,0) scale(${1 - Math.min(0.12, dy / 2500)})`
        : "";
    }
    if (backdrop) {
      backdrop.style.transition = transition;
      backdrop.style.opacity = dy ? String(1 - Math.min(0.75, dy / 500)) : "";
    }
  };
  const trackX = () =>
    new DOMMatrixReadOnly(getComputedStyle(trackRef.current as Element).transform).m41;
  /**
   * Commits a turn in flight, at once and in the same frame (flushSync), so the pictures are
   * already laid out around the new one. Returns how far the track still is from resting under
   * it, so a turn that starts now can carry on from exactly where the picture is on screen.
   */
  const finishTurn = () => {
    const t = turning.current;
    if (!t) return 0;
    window.clearTimeout(t.timer);
    turning.current = null;
    const width = stageRef.current?.clientWidth ?? window.innerWidth;
    const rest = trackX() + t.dir * width;
    flushSync(() => onIndex((t.from + t.dir + total) % total));
    return rest;
  };

  /** Slides to the next (1) or previous (-1) picture from where the track is now. */
  const go = (dir: 1 | -1, speed = 0) => {
    // A quick second press continues from mid-slide instead of snapping or being lost.
    const rest = turning.current ? finishTurn() : trackX();
    const at = indexRef.current;
    const width = stageRef.current?.clientWidth ?? window.innerWidth;
    if (total < 2 || !canGoFrom(at, dir)) {
      setTrack(rest);
      void trackRef.current?.offsetWidth;
      setTrack(0, 260);
      return;
    }
    setTrack(rest);
    // Apply the start position before the transition, or the browser animates from the old one.
    void trackRef.current?.offsetWidth;
    const left = Math.abs(-dir * width - rest);
    // Keep the finger's speed into the slide, within sensible bounds; shorter when mid-slide.
    const ms = Math.round(
      Math.min(340, Math.max(120, speed ? left / speed : (left / width) * 300)),
    );
    setTrack(-dir * width, ms);
    turning.current = { timer: window.setTimeout(finishTurn, ms), from: at, dir };
  };
  // The new picture is now the centre one: put the track back under it in the same frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the picture changes
  useLayoutEffect(() => {
    setTrack(0);
  }, [index]);
  useEffect(() => () => window.clearTimeout(turning.current?.timer), []);

  /** Speed over the last 100ms of the gesture, in px/ms along the axis. */
  const speedOf = (g: Gesture, axis: "x" | "y") => {
    const last = g.trail.at(-1);
    const first = last && (g.trail.find((p) => last.t - p.t <= 100) ?? g.trail[0]);
    if (!last || !first || last.t <= first.t) return 0;
    return (last[axis] - first[axis]) / (last.t - first.t);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse") return;
    if (gesture.current) {
      // A second finger: let go of the first gesture rather than fight it.
      gesture.current = null;
      setTrack(0, 260);
      setPull(0, true);
      return;
    }
    // Catch a picture that is still sliding where it is, rather than snapping it into place.
    const base = turning.current ? finishTurn() : 0;
    setTrack(base);
    moved.current = false;
    const p = { x: e.clientX, y: e.clientY, t: e.timeStamp };
    // Touch pointers stay with the element they started on, so no capture is needed.
    gesture.current = { id: e.pointerId, ...p, base, axis: null, trail: [p] };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    const dx = e.clientX - g.x;
    const dy = e.clientY - g.y;
    g.trail.push({ x: e.clientX, y: e.clientY, t: e.timeStamp });
    if (g.trail.length > 12) g.trail.shift();
    if (g.axis === null) {
      if (Math.hypot(dx, dy) < SLOP_PX) return;
      if ((Math.abs(dx) > Math.abs(dy) || g.base) && total > 1) g.axis = "x";
      else if (dy > 0) g.axis = "down";
      else {
        // Up, or sideways with one picture: nothing to do with this gesture.
        gesture.current = null;
        if (g.base) setTrack(0, 260);
        return;
      }
      moved.current = true;
      // Start from where the finger is now, so the picture doesn't jump by the slop.
      g.x = e.clientX - Math.sign(dx) * (g.axis === "x" ? SLOP_PX : 0);
      g.y = e.clientY - (g.axis === "down" ? SLOP_PX : 0);
    }
    if (g.axis === "x") {
      let px = g.base + e.clientX - g.x;
      // Past either end with nothing there: follow at a third of the finger's travel.
      if (!canGo(px < 0 ? 1 : -1)) px /= 3;
      setTrack(px);
    } else setPull(Math.max(0, e.clientY - g.y), false);
  };
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    const g = gesture.current;
    if (!g || g.id !== e.pointerId) return;
    gesture.current = null;
    const cancelled = e.type === "pointercancel";
    // A tap that caught a sliding picture: let it settle.
    if (g.axis === null && g.base) setTrack(0, 260);
    if (g.axis === "x") {
      const width = stageRef.current?.clientWidth ?? window.innerWidth;
      const dx = g.base + e.clientX - g.x;
      const v = speedOf(g, "x");
      const flick = Math.abs(v) >= FLICK_PAGE_PX_PER_MS && Math.sign(v) === Math.sign(dx);
      if (!cancelled && (Math.abs(dx) >= width * PAGE_SHARE || flick))
        go(dx < 0 ? 1 : -1, Math.abs(v));
      else setTrack(0, 260);
    } else if (g.axis === "down") {
      const dy = Math.max(0, e.clientY - g.y);
      const v = speedOf(g, "y");
      if (!cancelled && (dy >= SWIPE_CLOSE_PX || v >= FLICK_CLOSE_PX_PER_MS)) {
        setPull(window.innerHeight, true);
        window.setTimeout(onClose, 160);
      } else setPull(0, true);
    }
  };

  const prev = () => go(-1);
  const next = () => go(1);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") prev();
      if (e.key === "ArrowRight") next();
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  });

  return createPortal(
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal aria-label="Media preview">
      <div ref={backdropRef} className="absolute inset-0 bg-black/92" aria-hidden />

      <div
        ref={stageRef}
        className="absolute inset-0 touch-none overflow-hidden"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onClickCapture={(e) => {
          // The click at the end of a swipe isn't a tap on the background.
          if (moved.current) {
            e.stopPropagation();
            moved.current = false;
          }
        }}
      >
        <div ref={trackRef} className="absolute inset-0 will-change-transform">
          {items.map((item, i) => {
            const at = offsetOf(i);
            const shown = Math.abs(at) <= 1;
            if (!near.has(item.id)) return null;
            return (
              <div
                key={item.id}
                className="absolute inset-0 flex items-center justify-center px-3 md:px-16"
                style={{
                  transform: `translate3d(${at * 100}%,0,0)`,
                  visibility: shown ? undefined : "hidden",
                }}
                aria-hidden={i !== index}
                onClick={(e) => {
                  if (e.target === e.currentTarget) onClose();
                }}
              >
                <ServerImg
                  src={item.url}
                  alt=""
                  sized
                  draggable={false}
                  className="max-h-[calc(100dvh-10rem)] max-w-full select-none object-contain md:max-w-[calc(100vw-8rem)]"
                  onError={() => onFailed(item.id)}
                />
              </div>
            );
          })}
        </div>
      </div>

      {/* The open picture's name, and where it lives on the computer. */}
      <div className="pointer-events-none absolute top-4 right-16 left-4 z-10 flex items-center gap-2 *:pointer-events-auto">
        <span
          className="min-w-0 truncate rounded-full border bg-background/90 px-3 py-1.5 text-xs text-foreground shadow-md backdrop-blur"
          title={current?.revealPath ?? current?.label}
        >
          {current ? mediaBasename(current.label) : ""}
        </span>
        {current?.revealPath && (
          <button
            type="button"
            title={`Show ${current.revealPath} in Finder`}
            className={cn(LIGHTBOX_BUTTON, "h-8 shrink-0 gap-1.5 px-3 text-xs")}
            onClick={() => {
              if (current.revealPath) void openLocalPath(current.revealPath);
            }}
          >
            <span className="inline-flex items-center gap-1.5">
              <FolderOpen className="size-4" />
              Show in Finder
            </span>
          </button>
        )}
      </div>

      {/* In the corner, not over the image, and solid in the app's theme so it reads on any picture. */}
      <button
        type="button"
        title="Close"
        aria-label="Close preview"
        className={cn(LIGHTBOX_BUTTON, "absolute top-4 right-4 z-10 size-10")}
        onClick={onClose}
      >
        <X className="size-5" />
      </button>

      {/* Arrows for mouse and keyboard; on touch screens a swipe does it and they'd cover the picture. */}
      {total > 1 && (
        <>
          <button
            type="button"
            title="Previous"
            aria-label="Previous"
            className={cn(
              LIGHTBOX_BUTTON,
              "absolute top-1/2 left-3 z-10 size-10 -translate-y-1/2 pointer-coarse:hidden",
            )}
            onClick={prev}
          >
            <ChevronLeft className="size-5" />
          </button>
          <button
            type="button"
            title="Next"
            aria-label="Next"
            className={cn(
              LIGHTBOX_BUTTON,
              "absolute top-1/2 right-3 z-10 size-10 -translate-y-1/2 pointer-coarse:hidden",
            )}
            onClick={next}
          >
            <ChevronRight className="size-5" />
          </button>
          <div className="pointer-events-none absolute inset-x-0 bottom-6 z-10 flex justify-center">
            <span className="rounded-full border bg-background/90 px-3 py-1 text-xs text-foreground tabular-nums shadow-md backdrop-blur">
              {index + 1} / {total}
            </span>
          </div>
        </>
      )}
    </div>,
    document.body,
  );
}
