import { ChevronLeft, ChevronRight, FolderOpen, X } from "lucide-react";
import {
  createContext,
  type ReactNode,
  type TouchEvent,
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

/** How far a swipe must go to change picture, and to close the preview. */
const SWIPE_PX = 50;
const SWIPE_CLOSE_PX = 90;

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
  const item = items[index]!;
  const total = items.length;
  // Touch: swipe sideways for the next or previous picture, down to close. The picture follows
  // the finger, and springs back when the swipe is too short.
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const sideways = drag ? Math.abs(drag.x) > Math.abs(drag.y) : false;
  const onTouchStart = (e: TouchEvent) => {
    const t = e.touches[0];
    touchStart.current = e.touches.length === 1 && t ? { x: t.clientX, y: t.clientY } : null;
  };
  const onTouchMove = (e: TouchEvent) => {
    const s = touchStart.current;
    const t = e.touches[0];
    if (s && t) setDrag({ x: t.clientX - s.x, y: t.clientY - s.y });
  };
  const onTouchEnd = () => {
    const d = drag;
    touchStart.current = null;
    setDrag(null);
    if (!d) return;
    if (Math.abs(d.x) > Math.abs(d.y)) {
      if (total > 1 && d.x <= -SWIPE_PX) onIndex((index + 1) % total);
      else if (total > 1 && d.x >= SWIPE_PX) onIndex((index - 1 + total) % total);
    } else if (d.y >= SWIPE_CLOSE_PX) onClose();
  };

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
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape and arrow keys are handled on window above
    <div
      className="fixed inset-0 z-[100] bg-black/92"
      role="dialog"
      aria-modal
      aria-label="Media preview"
      onClick={onClose}
    >
      {/* In the corner, not over the image, and solid in the app's theme so it reads on any picture. */}
      <button
        type="button"
        title="Close"
        aria-label="Close preview"
        className={cn(LIGHTBOX_BUTTON, "absolute top-4 right-4 z-10 size-10")}
        onClick={(e) => {
          e.stopPropagation();
          onClose();
        }}
      >
        <X className="size-5" />
      </button>

      {/* biome-ignore lint/a11y/useKeyWithClickEvents lint/a11y/noStaticElementInteractions: only stops backdrop clicks from closing */}
      <div
        className="flex h-full touch-none items-center justify-center px-16"
        onClick={(e) => e.stopPropagation()}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
      >
        {total > 1 && (
          <button
            type="button"
            title="Previous"
            aria-label="Previous"
            className={cn(LIGHTBOX_BUTTON, "absolute left-3 z-10 size-10")}
            onClick={() => onIndex((index - 1 + total) % total)}
          >
            <ChevronLeft className="size-5" />
          </button>
        )}
        <div
          className={cn(
            "flex items-center justify-center",
            !drag && "transition-[transform,opacity] duration-200 ease-out",
          )}
          style={
            drag
              ? sideways
                ? { transform: `translateX(${drag.x}px)` }
                : {
                    transform: `translateY(${Math.max(0, drag.y)}px)`,
                    opacity: 1 - Math.min(0.6, Math.max(0, drag.y) / 400),
                  }
              : undefined
          }
        >
          <ServerImg
            key={item.id}
            src={item.url}
            alt=""
            sized
            className="max-h-[calc(100vh-10rem)] max-w-[calc(100vw-8rem)] object-contain"
            onError={() => onFailed(item.id)}
          />
        </div>
        {total > 1 && (
          <button
            type="button"
            title="Next"
            aria-label="Next"
            className={cn(LIGHTBOX_BUTTON, "absolute right-3 z-10 size-10")}
            onClick={() => onIndex((index + 1) % total)}
          >
            <ChevronRight className="size-5" />
          </button>
        )}
      </div>

      {total > 1 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 flex justify-center">
          <span className="rounded-full border bg-background/90 px-3 py-1 text-xs text-foreground tabular-nums shadow-md backdrop-blur">
            {index + 1} / {total}
          </span>
        </div>
      )}
    </div>,
    document.body,
  );
}
