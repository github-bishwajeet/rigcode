import { ImageOff } from "lucide-react";
import { type ImgHTMLAttributes, useState } from "react";
import { cn } from "@/lib/utils";

export type ImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> & {
  /** Undefined while the address is still being worked out (an image coming over the relay). */
  src: string | undefined;
  /**
   * For images sized by their own pixels (in a reply, the preview): keeps the shimmer and the
   * fallback big enough to see. Leave off when the class already gives the box a size.
   */
  sized?: boolean;
};

/**
 * An <img> that never shows the browser's broken-image icon. While it loads it's a shimmer in the
 * same box; if it fails it becomes a quiet "couldn't load" tile. `onError` still fires, so callers
 * that hide failed images keep doing so.
 */
export function Img({ src, alt, className, sized, onLoad, onError, ...rest }: ImgProps) {
  // Keyed by address so a new src starts loading again instead of keeping the old state.
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  if (src !== undefined && failed === src) {
    return (
      <span
        role="img"
        aria-label={alt ? `${alt}: couldn't load` : "Image couldn't load"}
        title="Couldn't load this image"
        className={cn(className, "rig-img-fallback", sized && "rig-img-sized")}
      >
        <ImageOff aria-hidden />
        {sized && <span className="text-xs">Couldn't load image</span>}
      </span>
    );
  }
  if (src === undefined) {
    return (
      <span
        role="img"
        aria-label={alt ? `${alt}: loading` : "Loading image"}
        aria-busy
        className={cn(className, "rig-img-shimmer", sized && "rig-img-sized")}
      />
    );
  }
  const loading = loaded !== src;
  return (
    <>
      {/* Browsers don't paint a loading <img>, so the shimmer is its own box until it's ready. */}
      {loading && (
        <span aria-hidden className={cn(className, "rig-img-shimmer", sized && "rig-img-sized")} />
      )}
      <img
        src={src}
        alt={alt}
        // Hidden but still loading (sr-only keeps it in the page, unlike display: none).
        className={loading ? "sr-only" : className}
        // An image already in the cache can finish before React sees the load event.
        ref={(el) => {
          if (el?.complete && el.naturalWidth > 0 && loaded !== src) setLoaded(src);
        }}
        onLoad={(e) => {
          // Show it only once it's decoded, so a big picture doesn't paint as a blank frame first
          // (the flash when the preview turns to a picture that just finished loading).
          const img = e.currentTarget;
          void img
            .decode()
            .catch(() => {})
            .then(() => setLoaded(src));
          onLoad?.(e);
        }}
        onError={(e) => {
          setFailed(src);
          onError?.(e);
        }}
        {...rest}
      />
    </>
  );
}
