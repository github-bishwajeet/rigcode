import useEmblaCarousel from "embla-carousel-react";
import { ChevronLeft, ChevronRight, FolderOpen, X } from "lucide-react";
import {
  createContext,
  type PointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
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
  const [index, setIndex] = useState<number | null>(null);
  const [failed, setFailed] = useState<Set<string>>(() => new Set());

  const visible = useMemo(() => items.filter((i) => !failed.has(i.id)), [items, failed]);

  const markFailed = useCallback((id: string) => {
    setFailed((prev) => {
      if (prev.has(id)) return prev;
      return new Set(prev).add(id);
    });
  }, []);

  const open = useCallback(
    (id: string) => {
      const i = visible.findIndex((x) => x.id === id);
      if (i >= 0) setIndex(i);
    },
    [visible],
  );

  // If the current slide disappears (failed load), step forward or close.
  useEffect(() => {
    if (index === null) return;
    if (!visible.length) {
      setIndex(null);
      return;
    }
    if (index >= visible.length) setIndex(visible.length - 1);
  }, [index, visible]);

  const api = useMemo(() => ({ items: visible, open, markFailed }), [visible, open, markFailed]);

  return (
    <GalleryContext.Provider value={api}>
      {children}
      {index !== null && visible[index] && (
        <MediaLightbox
          items={visible}
          index={index}
          onIndex={setIndex}
          onClose={() => setIndex(null)}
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

/** Preview buttons: solid theme colors with a border and shadow, visible over light or dark images. */
const LIGHTBOX_BUTTON =
  "grid place-items-center rounded-full border bg-background/90 text-foreground shadow-lg backdrop-blur transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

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
  // Sideways swipes are Embla's: the neighbouring pictures slide in with the finger and it
  // settles with momentum. Loops when there's more than one picture.
  const [viewportRef, embla] = useEmblaCarousel({
    startIndex: index,
    loop: total > 2,
    duration: 24,
    skipSnaps: false,
  });

  // Embla → parent: the picture it settled on.
  useEffect(() => {
    if (!embla) return;
    const onSelect = () => onIndex(embla.selectedScrollSnap());
    embla.on("select", onSelect);
    return () => {
      embla.off("select", onSelect);
    };
  }, [embla, onIndex]);
  // Parent → Embla: arrows, keys, or the list changing.
  useEffect(() => {
    if (embla && embla.selectedScrollSnap() !== index) embla.scrollTo(index);
  }, [embla, index]);
  useEffect(() => {
    embla?.reInit({ loop: total > 2 });
  }, [embla, total]);

  // Pictures load as they come near, and stay loaded so swiping back doesn't flash.
  const [near, setNear] = useState<Set<number>>(() => new Set([index]));
  useEffect(() => {
    setNear((prev) => {
      const want = [index, (index + 1) % total, (index - 1 + total) % total];
      if (want.every((i) => prev.has(i))) return prev;
      return new Set([...prev, ...want]);
    });
  }, [index, total]);

  // Swipe down to close. Styles are set directly while dragging so it tracks the finger at
  // full frame rate; Embla ignores gestures that start out vertical.
  const stageRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const pull = useRef<{ id: number; x: number; y: number; t: number; down: boolean | null } | null>(
    null,
  );
  const setPull = (dy: number, animate: boolean) => {
    const stage = stageRef.current;
    const backdrop = backdropRef.current;
    const transition = animate ? "transform 220ms ease-out, opacity 220ms ease-out" : "none";
    if (stage) {
      stage.style.transition = transition;
      stage.style.transform = dy
        ? `translateY(${dy}px) scale(${1 - Math.min(0.12, dy / 2500)})`
        : "";
    }
    if (backdrop) {
      backdrop.style.transition = transition;
      backdrop.style.opacity = dy ? String(1 - Math.min(0.75, dy / 500)) : "";
    }
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" || pull.current) return;
    pull.current = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, down: null };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const p = pull.current;
    if (!p || p.id !== e.pointerId) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (p.down === null && Math.hypot(dx, dy) > 8) p.down = dy > 0 && Math.abs(dy) > Math.abs(dx);
    if (p.down) setPull(Math.max(0, dy), false);
  };
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    const p = pull.current;
    if (!p || p.id !== e.pointerId) return;
    pull.current = null;
    if (!p.down) return;
    const dy = Math.max(0, e.clientY - p.y);
    const speed = dy / Math.max(1, e.timeStamp - p.t);
    if (e.type !== "pointercancel" && (dy >= SWIPE_CLOSE_PX || speed >= FLICK_CLOSE_PX_PER_MS)) {
      setPull(window.innerHeight, true);
      window.setTimeout(onClose, 160);
    } else setPull(0, true);
  };

  const prev = () => (embla ? embla.scrollPrev() : onIndex((index - 1 + total) % total));
  const next = () => (embla ? embla.scrollNext() : onIndex((index + 1) % total));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowLeft") onIndex((index - 1 + total) % total);
      if (e.key === "ArrowRight") onIndex((index + 1) % total);
    };
    window.addEventListener("keydown", onKey);
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
    };
  }, [index, total, onClose, onIndex]);

  return createPortal(
    <div className="fixed inset-0 z-[100]" role="dialog" aria-modal aria-label="Media preview">
      <div ref={backdropRef} className="absolute inset-0 bg-black/92" aria-hidden />

      <div
        ref={stageRef}
        className="absolute inset-0 touch-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div ref={viewportRef} className="h-full overflow-hidden">
          <div className="flex h-full">
            {items.map((item, i) => (
              <div
                key={item.id}
                className="flex h-full min-w-0 shrink-0 grow-0 basis-full items-center justify-center px-3 md:px-16"
                aria-hidden={i !== index}
                onClick={(e) => {
                  if (e.target === e.currentTarget) onClose();
                }}
              >
                {near.has(i) && (
                  <ServerImg
                    src={item.url}
                    alt=""
                    sized
                    draggable={false}
                    className="max-h-[calc(100dvh-10rem)] max-w-full select-none object-contain md:max-w-[calc(100vw-8rem)]"
                    onError={() => onFailed(item.id)}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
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
