import { common } from "lowlight";
import { Check, Copy, Image as ImageIcon } from "lucide-react";
import {
  Children,
  createContext,
  isValidElement,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { LANGUAGE_ALIASES } from "../lib/highlight";
import {
  isLocalMediaPath,
  isLocalPath,
  linkifyPaths,
  looksLikeRelativeMediaPath,
  normalizeLocalPath,
  PathChip,
} from "../lib/pathify";
import { Img } from "./Img";
import { ServerImg } from "./ServerImg";

const CwdContext = createContext("");
/** When true, local media is left as text/code — message-level MediaGrid shows previews. */
const SuppressMediaContext = createContext(true);

const rehypePlugins = [
  // Only blocks that name their language are colored; guessing is slow and often wrong.
  [rehypeHighlight, { languages: common, aliases: LANGUAGE_ALIASES, detect: false }],
] as never;

function CodeBlock({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  const [copied, setCopied] = useState(false);
  return (
    <div className="rig-code group/code relative">
      <pre ref={ref}>{children}</pre>
      <button
        type="button"
        title="Copy"
        onClick={() => {
          void navigator.clipboard.writeText(ref.current?.textContent ?? "").then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        className="absolute top-1.5 right-1.5 rounded-md border bg-popover p-1 text-muted-foreground opacity-0 transition-opacity group-hover/code:opacity-100 hover:text-foreground"
      >
        {copied ? <Check size={12} /> : <Copy size={12} />}
      </button>
    </div>
  );
}

function codeText(children: ReactNode): string {
  return Children.toArray(children)
    .map((c) => {
      if (typeof c === "string" || typeof c === "number") return String(c);
      if (isValidElement<{ children?: ReactNode }>(c)) return codeText(c.props.children);
      return "";
    })
    .join("");
}

function SvgPreview({ code }: { code: string }) {
  const url = useMemo(() => {
    const blob = new Blob([code], { type: "image/svg+xml" });
    return URL.createObjectURL(blob);
  }, [code]);
  useEffect(() => () => URL.revokeObjectURL(url), [url]);
  return (
    <Img src={url} alt="" sized className="my-2 max-h-80 max-w-full bg-background object-contain" />
  );
}

/** Hosts whose images load by themselves: GitHub avatars. (This computer's are never remote.) */
const TRUSTED_IMAGE_HOSTS = new Set(["avatars.githubusercontent.com"]);

/**
 * The host of an image on another computer, or null for this one's. Agent output can contain
 * any URL, and loading it tells that server you read it (and whatever the URL carries), so
 * those wait for a click.
 */
export function remoteImageHost(src: string): string | null {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return null; // relative: served by Rig
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  const host = url.hostname;
  if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return null;
  if (typeof location !== "undefined" && url.host === location.host) return null;
  if (url.protocol === "https:" && TRUSTED_IMAGE_HOSTS.has(host)) return null;
  return url.host;
}

function RemoteImage({ src, alt, host }: { src: string; alt: string; host: string }) {
  const [load, setLoad] = useState(false);
  if (load)
    return (
      <Img
        src={src}
        alt={alt}
        sized
        referrerPolicy="no-referrer"
        className="my-2 max-h-96 max-w-full bg-background object-contain"
      />
    );
  return (
    <button
      type="button"
      onClick={() => setLoad(true)}
      title={src}
      className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] text-muted-foreground hover:bg-muted hover:text-foreground"
    >
      <ImageIcon className="size-3.5 shrink-0" />
      <span className="truncate">
        Load image from {host}
        {alt ? `: ${alt}` : ""}
      </span>
    </button>
  );
}

function MdImage({ src, alt }: { src?: string; alt?: string }) {
  const suppress = useContext(SuppressMediaContext);
  if (!src) return null;

  if (
    suppress &&
    (src.startsWith("/__rig/attachments/") ||
      isLocalMediaPath(src) ||
      looksLikeRelativeMediaPath(src))
  ) {
    return null;
  }

  if (isLocalPath(src) && !isLocalMediaPath(src)) {
    return <PathChip path={normalizeLocalPath(src)} />;
  }

  const remote = remoteImageHost(src);
  if (remote) return <RemoteImage src={src} alt={alt ?? ""} host={remote} />;

  return (
    <ServerImg
      src={src}
      alt={alt ?? ""}
      sized
      className="my-2 max-h-96 max-w-full bg-background object-contain"
    />
  );
}

function MdLink({ href, children }: { href?: string; children?: ReactNode }) {
  const cwd = useContext(CwdContext);
  if (href && (isLocalPath(href) || looksLikeRelativeMediaPath(href))) {
    return <PathChip path={normalizeLocalPath(href)} cwd={cwd} />;
  }
  if (!href) return <span>{children}</span>; // no link, or one with an unsafe scheme
  return (
    <a href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function MdText({ children }: { children?: ReactNode }) {
  const cwd = useContext(CwdContext);
  return (
    <>
      {Children.map(children, (child) =>
        typeof child === "string" ? linkifyPaths(child, cwd) : child,
      )}
    </>
  );
}

function MdCode({
  className,
  children,
  ...props
}: {
  className?: string;
  children?: ReactNode;
  inline?: boolean;
}) {
  const cwd = useContext(CwdContext);
  const lang = /language-([\w-]+)/.exec(className ?? "")?.[1];
  if (lang === "svg" || lang === "xml") {
    const code = codeText(children).replace(/\n$/, "");
    if (code.includes("<svg")) return <SvgPreview code={code} />;
  }
  // Inline media paths → folder chip (basename); MediaGrid shows the preview.
  if (!className) {
    const raw = codeText(children).trim();
    if (isLocalMediaPath(raw) || looksLikeRelativeMediaPath(raw) || isLocalPath(raw)) {
      return <PathChip path={raw} cwd={cwd} />;
    }
    return <code {...props}>{children}</code>;
  }
  return (
    <code className={className} {...props}>
      {children}
    </code>
  );
}

const remarkPlugins = [remarkGfm];
const components = {
  pre: CodeBlock,
  img: MdImage,
  a: MdLink,
  p: ({ children }: { children?: ReactNode }) => (
    <p>
      <MdText>{children}</MdText>
    </p>
  ),
  li: ({ children }: { children?: ReactNode }) => (
    <li>
      <MdText>{children}</MdText>
    </li>
  ),
  // A wide table scrolls sideways inside its own box, like a code block, instead of stretching
  // the whole thread past the screen (most visible on a phone).
  table: ({ children }: { children?: ReactNode }) => (
    <div className="rig-table">
      <table>{children}</table>
    </div>
  ),
  td: ({ children }: { children?: ReactNode }) => (
    <td>
      <MdText>{children}</MdText>
    </td>
  ),
  code: MdCode,
};

const SAFE_SCHEME = /^(?:https?|mailto|file)$/i;

/**
 * Links and images in agent output keep only safe schemes: http(s), mailto, file (shown as a path
 * chip), data: images, and anything without a scheme (relative paths, /__rig/ files, ~/ paths,
 * #anchors, Windows drive paths). Everything else, such as javascript:, becomes no link at all.
 */
function safeUrl(url: string, key: string): string {
  const colon = url.indexOf(":");
  if (colon === -1) return url;
  const scheme = url.slice(0, colon);
  if (/[/?#]/.test(scheme)) return url; // the colon is in the path, not a scheme
  if (/^[a-z]$/i.test(scheme) && /^[\\/]/.test(url.slice(colon + 1))) return url; // C:\ or C:/
  if (SAFE_SCHEME.test(scheme)) return url;
  if (key === "src" && /^data:image\//i.test(url)) return url;
  return "";
}

/** One stretch of markdown. Memoized, so finished blocks of a streaming reply aren't redone. */
const Block = memo(function Block({ text, plain }: { text: string; plain?: boolean }) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      // The block a reply is still writing isn't colored: highlighting a long code block on every
      // frame is the slowest part of streaming. It's colored once it's finished.
      rehypePlugins={plain ? undefined : rehypePlugins}
      components={components}
      urlTransform={safeUrl}
    >
      {text}
    </ReactMarkdown>
  );
});

/**
 * Splits markdown at blank lines that start a new top-level block: outside code fences, and not
 * before an indented line or a list item (those continue the block above). Rendering each piece
 * on its own gives the same output, but only the last piece changes while a reply streams.
 * Exported for tests.
 */
export function splitBlocks(text: string): string[] {
  const lines = text.split("\n");
  const blocks: string[] = [];
  let start = 0;
  let fence: string | null = null;
  let blank = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker[0] === fence[0]) fence = null;
      continue;
    }
    if (!line.trim()) {
      blank = true;
      continue;
    }
    if (blank && i > start && !/^\s/.test(line) && !/^([-*+]|\d+[.)])\s/.test(line)) {
      blocks.push(lines.slice(start, i).join("\n"));
      start = i;
    }
    blank = false;
    if (marker) fence = marker;
  }
  blocks.push(lines.slice(start).join("\n"));
  return blocks;
}

export function Markdown({
  text,
  cwd,
  suppressMedia = true,
  live = false,
}: {
  text: string;
  cwd?: string;
  /** Still streaming: the last block isn't syntax-highlighted until more text follows it. */
  live?: boolean;
  /** Hide inline local media (default); pair with MediaGrid at the message level. */
  suppressMedia?: boolean;
}) {
  const blocks = useMemo(() => splitBlocks(text), [text]);
  return (
    <CwdContext.Provider value={cwd ?? ""}>
      <SuppressMediaContext.Provider value={suppressMedia}>
        <div className="prose-rig leading-relaxed break-words [overflow-wrap:anywhere]">
          {blocks.map((block, i) => (
            // Blocks only ever grow at the end, so the index is a stable key.
            // biome-ignore lint/suspicious/noArrayIndexKey: see above
            <Block key={i} text={block} plain={live && i === blocks.length - 1} />
          ))}
        </div>
      </SuppressMediaContext.Provider>
    </CwdContext.Provider>
  );
}
