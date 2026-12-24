import { useServerSrc } from "../lib/media-src";
import { Img, type ImgProps } from "./Img";

/**
 * An <img> for something the Mac serves; works through the relay too (see useServerSrc). Shows a
 * shimmer while it loads and a "couldn't load" tile instead of the browser's broken icon.
 */
export function ServerImg({ src, ...rest }: Omit<ImgProps, "src"> & { src: string }) {
  const url = useServerSrc(src);
  return <Img src={url} {...rest} />;
}
