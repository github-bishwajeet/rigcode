import type { AppAction, AppItem } from "@rigcode/contracts";
import { ago, appJson, need } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

/**
 * Figma: browse a team's projects and files, open a file by its link, and hand a frame to the
 * agent with a fresh render and a compact description of its layers, so it can build the design.
 *
 * Item ids: a file is its key, a frame or layer is `key:nodeId` (node ids have colons of their
 * own, so split at the first one), a comment is `key#commentId`.
 */

type Color = { r: number; g: number; b: number; a?: number };
type Paint = {
  type: string;
  visible?: boolean;
  opacity?: number;
  color?: Color;
  gradientStops?: { color: Color; position: number }[];
};
type Effect = {
  type: string;
  visible?: boolean;
  radius?: number;
  color?: Color;
  offset?: { x: number; y: number };
  spread?: number;
};
type TypeStyle = {
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: number;
  lineHeightPx?: number;
  letterSpacing?: number;
  textAlignHorizontal?: string;
  italic?: boolean;
  textCase?: string;
  textDecoration?: string;
};

export type FigmaNode = {
  id: string;
  name: string;
  type: string;
  visible?: boolean;
  opacity?: number;
  children?: FigmaNode[];
  absoluteBoundingBox?: { x: number; y: number; width: number; height: number } | null;
  layoutMode?: "NONE" | "HORIZONTAL" | "VERTICAL" | "GRID";
  layoutWrap?: string;
  primaryAxisAlignItems?: string;
  counterAxisAlignItems?: string;
  layoutSizingHorizontal?: string;
  layoutSizingVertical?: string;
  paddingLeft?: number;
  paddingRight?: number;
  paddingTop?: number;
  paddingBottom?: number;
  itemSpacing?: number;
  fills?: Paint[];
  strokes?: Paint[];
  strokeWeight?: number;
  cornerRadius?: number;
  rectangleCornerRadii?: number[];
  effects?: Effect[];
  characters?: string;
  style?: TypeStyle;
  componentId?: string;
  clipsContent?: boolean;
};

type FileResponse = { name: string; lastModified?: string; document: FigmaNode };
type NodesResponse = {
  name: string;
  lastModified?: string;
  nodes: Record<
    string,
    { document: FigmaNode; components?: Record<string, { name: string }> } | null
  >;
};
type Comment = {
  id: string;
  message: string;
  parent_id?: string;
  created_at?: string;
  resolved_at?: string | null;
  user?: { handle?: string };
  client_meta?: { node_id?: string } | null;
};

/** api.figma.com by default. RIG_FIGMA_API: tests. */
function base(ctx: AppCtx) {
  return (ctx.env.RIG_FIGMA_API ?? "https://api.figma.com/v1").replace(/\/+$/, "");
}

const call = <T>(ctx: AppCtx, path: string, init?: RequestInit & { json?: unknown }) =>
  appJson<T>(ctx, "Figma", `${base(ctx)}${path}`, {
    ...init,
    headers: { "x-figma-token": ctx.creds.token ?? "" },
  });

const enc = encodeURIComponent;

/** The team id from a plain number or a pasted team link. */
export function teamId(raw: string | undefined): string | null {
  const v = raw?.trim();
  if (!v) return null;
  const m = /^\d+$/.test(v) ? v : /\/team\/(\d+)/.exec(v)?.[1];
  if (!m) throw new AppError("The team ID is the number in a team link: figma.com/files/team/…");
  return m;
}

/**
 * A file key, and the node it points at, from a Figma link (design, file, proto, board, with or
 * without a branch) or a bare key. Links write node ids with "-" where the API uses ":".
 */
export function parseFigmaRef(raw: string): { key: string; node?: string } | null {
  const v = raw.trim();
  if (/^[A-Za-z0-9]{10,128}$/.test(v)) return { key: v };
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`);
  } catch {
    return null;
  }
  if (!/(^|\.)figma\.com$/i.test(url.hostname)) return null;
  const m =
    /^\/(?:design|file|proto|board|slides|deck)\/([A-Za-z0-9]+)(?:\/branch\/([A-Za-z0-9]+))?/.exec(
      url.pathname,
    );
  if (!m?.[1]) return null;
  const key = m[2] ?? m[1];
  const nodeParam = url.searchParams.get("node-id");
  const node = nodeParam ? nodeParam.replace(/-/g, ":") : undefined;
  return node ? { key, node } : { key };
}

function splitId(id: string): { key: string; node?: string; comment?: string } {
  const hash = id.indexOf("#");
  if (hash > 0) return { key: id.slice(0, hash), comment: id.slice(hash + 1) };
  const colon = id.indexOf(":");
  if (colon > 0) return { key: id.slice(0, colon), node: id.slice(colon + 1) };
  return { key: id };
}

export function nodeUrl(key: string, node?: string) {
  const u = `https://www.figma.com/design/${key}`;
  return node ? `${u}?node-id=${enc(node.replace(/:/g, "-"))}` : u;
}

const size = (n: FigmaNode) => {
  const b = n.absoluteBoundingBox;
  return b ? `${Math.round(b.width)}×${Math.round(b.height)}` : undefined;
};

const COMMENT: AppAction = {
  id: "comment",
  label: "Comment",
  fields: [{ key: "message", label: "Comment", kind: "textarea" }],
};
const REPLY: AppAction = {
  id: "reply",
  label: "Reply",
  fields: [{ key: "message", label: "Reply", kind: "textarea" }],
};

function frameItem(key: string, n: FigmaNode, page?: string): AppItem {
  return {
    id: `${key}:${n.id}`,
    title: n.name || "Untitled",
    subtitle: page,
    meta: [
      size(n),
      n.type === "FRAME" ? undefined : n.type.toLowerCase().replace(/_/g, " "),
    ].filter((m): m is string => !!m),
    url: nodeUrl(key, n.id),
    context: true,
  };
}

function fileItem(key: string, name: string, lastModified?: string): AppItem {
  return {
    id: key,
    title: name || "Untitled",
    subtitle: "Comments on this file",
    meta: [ago(lastModified)].filter((m): m is string => !!m),
    url: nodeUrl(key),
    opens: { view: "comments", label: "Comments" },
    actions: [COMMENT],
    context: true,
  };
}

/** A file's top-level frames on every page, the linked node first. */
async function frames(ctx: AppCtx, key: string, focus?: string) {
  const file = await call<FileResponse>(ctx, `/files/${enc(key)}?depth=2`);
  const items: AppItem[] = [];
  let first: AppItem | undefined;
  for (const page of file.document?.children ?? []) {
    if (focus && page.id === focus) continue; // A link to a page: its frames are listed anyway.
    for (const n of page.children ?? []) {
      if (n.visible === false) continue;
      const item = frameItem(key, n, page.name);
      if (focus && n.id === focus) first = item;
      else items.push(item);
    }
  }
  const isPage = file.document?.children?.some((p) => p.id === focus);
  if (focus && !first && !isPage) {
    // A layer deeper in the file: look it up by itself.
    try {
      const r = await call<NodesResponse>(
        ctx,
        `/files/${enc(key)}/nodes?ids=${enc(focus)}&depth=1`,
      );
      const doc = r.nodes[focus]?.document;
      if (doc) first = frameItem(key, doc, "Linked layer");
    } catch {
      // The rest of the file is still useful without it.
    }
  }
  const all = [...(first ? [first] : []), fileItem(key, file.name, file.lastModified), ...items];
  return {
    items: all,
    note: items.length || first ? undefined : "This file has no frames yet.",
  };
}

// ---------- Writing a node out for the agent ----------

const hex2 = (v: number) =>
  Math.round(Math.min(1, Math.max(0, v)) * 255)
    .toString(16)
    .padStart(2, "0")
    .toUpperCase();

export function hex(c: Color, opacity = 1): string {
  const a = (c.a ?? 1) * opacity;
  const rgb = `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
  return a < 0.995 ? `${rgb} ${Math.round(a * 100)}%` : rgb;
}

function paints(list: Paint[] | undefined): string | undefined {
  const shown = (list ?? []).filter((p) => p.visible !== false);
  if (!shown.length) return undefined;
  return shown
    .map((p) => {
      if (p.type === "SOLID" && p.color) return hex(p.color, p.opacity ?? 1);
      if (p.type.startsWith("GRADIENT") && p.gradientStops?.length)
        return `${p.type.slice(9).toLowerCase()} gradient ${p.gradientStops
          .map((s) => hex(s.color, p.opacity ?? 1))
          .join(" → ")}`;
      return p.type.toLowerCase();
    })
    .join(", ");
}

const px = (n: number) => String(Math.round(n * 100) / 100);

function describe(n: FigmaNode, components: Record<string, { name: string }>): string {
  const parts: string[] = [`${n.type} "${n.name}"`];
  const s = size(n);
  if (s) parts.push(s);
  if (n.type === "INSTANCE" && n.componentId && components[n.componentId])
    parts.push(`instance of ${components[n.componentId]?.name}`);
  if (n.layoutMode && n.layoutMode !== "NONE") {
    const l = [
      `auto-layout ${n.layoutMode === "HORIZONTAL" ? "row" : n.layoutMode === "VERTICAL" ? "column" : "grid"}`,
    ];
    if (n.layoutWrap === "WRAP") l.push("wrap");
    const pad = [n.paddingTop, n.paddingRight, n.paddingBottom, n.paddingLeft].map((p) => p ?? 0);
    if (pad.some((p) => p)) l.push(`padding ${pad.map(px).join(" ")}`);
    if (n.itemSpacing) l.push(`gap ${px(n.itemSpacing)}`);
    if (n.primaryAxisAlignItems && n.primaryAxisAlignItems !== "MIN")
      l.push(`justify ${n.primaryAxisAlignItems.toLowerCase()}`);
    if (n.counterAxisAlignItems && n.counterAxisAlignItems !== "MIN")
      l.push(`align ${n.counterAxisAlignItems.toLowerCase()}`);
    parts.push(l.join(", "));
  }
  const sizing = [
    n.layoutSizingHorizontal && n.layoutSizingHorizontal !== "FIXED"
      ? `width ${n.layoutSizingHorizontal.toLowerCase()}`
      : undefined,
    n.layoutSizingVertical && n.layoutSizingVertical !== "FIXED"
      ? `height ${n.layoutSizingVertical.toLowerCase()}`
      : undefined,
  ].filter(Boolean);
  if (sizing.length) parts.push(sizing.join(", "));
  if (n.type === "TEXT") {
    if (n.characters) {
      const t = n.characters.replace(/\s+/g, " ").trim();
      parts.push(JSON.stringify(t.length > 200 ? `${t.slice(0, 200)}…` : t));
    }
    const st = n.style;
    if (st) {
      const f = [
        st.fontFamily,
        st.fontSize && `${px(st.fontSize)}px`,
        st.fontWeight && String(st.fontWeight),
        st.italic && "italic",
        st.lineHeightPx && `line-height ${px(st.lineHeightPx)}px`,
        st.letterSpacing && `letter-spacing ${px(st.letterSpacing)}px`,
        st.textAlignHorizontal && st.textAlignHorizontal !== "LEFT"
          ? `align ${st.textAlignHorizontal.toLowerCase()}`
          : undefined,
        st.textCase && st.textCase !== "ORIGINAL" ? st.textCase.toLowerCase() : undefined,
      ].filter(Boolean);
      if (f.length) parts.push(f.join(" "));
    }
    const color = paints(n.fills);
    if (color) parts.push(`color ${color}`);
  } else {
    const fill = paints(n.fills);
    if (fill) parts.push(`fill ${fill}`);
  }
  const stroke = paints(n.strokes);
  if (stroke && n.strokeWeight) parts.push(`border ${px(n.strokeWeight)} ${stroke}`);
  if (n.rectangleCornerRadii?.some((r) => r !== n.rectangleCornerRadii?.[0]))
    parts.push(`radius ${n.rectangleCornerRadii.map(px).join(" ")}`);
  else if (n.cornerRadius) parts.push(`radius ${px(n.cornerRadius)}`);
  for (const e of n.effects ?? []) {
    if (e.visible === false) continue;
    if (e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
      parts.push(
        `${e.type === "DROP_SHADOW" ? "shadow" : "inner shadow"} ${px(e.offset?.x ?? 0)} ${px(e.offset?.y ?? 0)} ${px(e.radius ?? 0)}${e.spread ? ` ${px(e.spread)}` : ""}${e.color ? ` ${hex(e.color)}` : ""}`,
      );
    else if (e.type.endsWith("BLUR"))
      parts.push(`${e.type.toLowerCase().replace("_", " ")} ${px(e.radius ?? 0)}`);
  }
  if (n.opacity !== undefined && n.opacity < 1)
    parts.push(`opacity ${Math.round(n.opacity * 100)}%`);
  return parts.join(" · ");
}

const MAX_DEPTH = 6;
const MAX_CHILDREN = 40;
const MAX_CHARS = 8000;

/** The layer tree, one line per layer, depth-limited and cut off near MAX_CHARS. */
export function nodeTree(root: FigmaNode, components: Record<string, { name: string }> = {}) {
  const lines: string[] = [];
  let used = 0;
  let cut = false;
  const walk = (n: FigmaNode, depth: number) => {
    if (cut || n.visible === false) return;
    const line = `${"  ".repeat(depth)}- ${describe(n, components)}`;
    if (used + line.length > MAX_CHARS) {
      cut = true;
      return;
    }
    lines.push(line);
    used += line.length + 1;
    const kids = (n.children ?? []).filter((c) => c.visible !== false);
    if (!kids.length) return;
    // Vector shapes inside icons say nothing useful for code.
    if (n.type === "BOOLEAN_OPERATION" || kids.every((c) => c.type === "VECTOR")) return;
    if (depth + 1 >= MAX_DEPTH) {
      lines.push(`${"  ".repeat(depth + 1)}- … ${kids.length} more layers`);
      return;
    }
    for (const c of kids.slice(0, MAX_CHILDREN)) walk(c, depth + 1);
    if (kids.length > MAX_CHILDREN && !cut)
      lines.push(`${"  ".repeat(depth + 1)}- … ${kids.length - MAX_CHILDREN} more layers`);
  };
  walk(root, 0);
  if (cut) lines.push("- … (cut short to fit; open the link for the rest)");
  return lines.join("\n");
}

async function frameContext(ctx: AppCtx, key: string, node: string) {
  const r = await call<NodesResponse>(
    ctx,
    `/files/${enc(key)}/nodes?ids=${enc(node)}&depth=${MAX_DEPTH}`,
  );
  const entry = r.nodes?.[node];
  if (!entry?.document)
    throw new AppError("Figma couldn't find that frame. It may have been deleted.");
  let image: string | null = null;
  try {
    const img = await call<{ err?: string | null; images?: Record<string, string | null> }>(
      ctx,
      `/images/${enc(key)}?ids=${enc(node)}&format=png&scale=2`,
    );
    image = img.images?.[node] ?? null;
  } catch {
    // The layer description still helps without a picture.
  }
  const doc = entry.document;
  return [
    `Figma frame "${doc.name}" in file "${r.name}"`,
    nodeUrl(key, node),
    "",
    [`Type: ${doc.type}`, size(doc) && `Size: ${size(doc)}`].filter(Boolean).join("\n"),
    image
      ? `Rendered PNG (2x): ${image}\nThis image link expires; ask Rig for the frame again to get a fresh one.`
      : "Figma couldn't render a picture of this frame.",
    "",
    "Layers (sizes in px, colors as hex; padding is top right bottom left):",
    nodeTree(doc, entry.components ?? {}),
  ].join("\n");
}

async function fileContext(ctx: AppCtx, key: string) {
  const file = await call<FileResponse>(ctx, `/files/${enc(key)}?depth=2`);
  const lines = [`Figma file "${file.name}"`, nodeUrl(key)];
  if (file.lastModified) lines.push(`Last modified: ${file.lastModified}`);
  let used = 0;
  for (const page of file.document?.children ?? []) {
    const head = `\nPage "${page.name}":`;
    lines.push(head);
    used += head.length;
    for (const n of page.children ?? []) {
      if (n.visible === false) continue;
      const line = `- ${n.type} "${n.name}"${size(n) ? ` ${size(n)}` : ""}: ${nodeUrl(key, n.id)}`;
      if (used + line.length > MAX_CHARS) {
        lines.push("- … (cut short to fit)");
        return lines.join("\n");
      }
      lines.push(line);
      used += line.length;
    }
  }
  return lines.join("\n");
}

async function comments(ctx: AppCtx, key: string) {
  const r = await call<{ comments?: Comment[] }>(ctx, `/files/${enc(key)}/comments`);
  return r.comments ?? [];
}

function commentItem(key: string, c: Comment, replies: number): AppItem {
  const text = c.message.replace(/\s+/g, " ").trim();
  return {
    id: `${key}#${c.id}`,
    title: text.length > 140 ? `${text.slice(0, 140)}…` : text || "(no text)",
    subtitle: c.user?.handle,
    meta: [
      ago(c.created_at),
      replies ? `${replies} ${replies === 1 ? "reply" : "replies"}` : undefined,
    ].filter((m): m is string => !!m),
    url: `${nodeUrl(key, c.client_meta?.node_id)}#${c.id}`,
    badge: c.resolved_at ? { text: "resolved", tone: "good" } : undefined,
    actions: [REPLY],
    context: true,
  };
}

async function commentContext(ctx: AppCtx, key: string, id: string) {
  const all = await comments(ctx, key);
  const c = all.find((x) => x.id === id);
  if (!c) throw new AppError("Figma couldn't find that comment. It may have been deleted.");
  const lines = [
    `Figma comment by ${c.user?.handle ?? "someone"}${c.created_at ? ` (${c.created_at})` : ""}${c.resolved_at ? ", resolved" : ""}`,
    `${nodeUrl(key, c.client_meta?.node_id)}#${c.id}`,
    "",
    c.message,
  ];
  for (const r of all.filter((x) => x.parent_id === id))
    lines.push("", `Reply by ${r.user?.handle ?? "someone"}: ${r.message}`);
  return lines.join("\n");
}

export const figma: AppConnector = {
  id: "figma",
  label: "Figma",
  description:
    "Your team's files and frames. Hand a frame to the agent with a render and its layout, colors and text, and answer comments.",
  category: "Design",
  auth: "token",
  fields: [
    {
      key: "token",
      label: "Personal access token",
      secret: true,
      placeholder: "figd_…",
      help: "Needs file content (read), comments (read and write) and projects (read).",
    },
    {
      key: "team",
      label: "Team ID",
      optional: true,
      placeholder: "1234567890",
      help: "To browse your team's projects: the number in a team link, figma.com/files/team/<id>/…",
    },
  ],
  helpUrl: "https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens",
  views: [
    { id: "files", label: "Files" },
    {
      id: "open",
      label: "Open a file",
      searchable: true,
      placeholder: "Paste a Figma link or file key",
    },
    { id: "project", label: "Project", nested: true },
    { id: "frames", label: "Frames", nested: true },
    {
      id: "comments",
      label: "Comments",
      nested: true,
      actions: [
        {
          id: "comment",
          label: "Comment on file",
          // The comments list's file comes as the id (a nested list's header action).
          fields: [{ key: "message", label: "Comment", kind: "textarea" }],
        },
      ],
    },
  ],

  async verify(ctx) {
    teamId(ctx.creds.team); // A wrong team ID is caught here, before it's saved.
    const me = await call<{ handle?: string; email?: string }>(ctx, "/me");
    return me?.handle || me?.email || null;
  },

  async list(ctx, view, { query, parent }) {
    if (view === "files") {
      const team = teamId(ctx.creds.team);
      if (!team)
        return {
          items: [],
          note: 'Add your team ID in Apps to browse its projects, or paste a file link in "Open a file".',
        };
      const r = await call<{ projects?: { id: string | number; name: string }[] }>(
        ctx,
        `/teams/${enc(team)}/projects`,
      );
      const items = (r.projects ?? []).map(
        (p): AppItem => ({
          id: String(p.id),
          title: p.name,
          url: `https://www.figma.com/files/project/${enc(String(p.id))}`,
          opens: { view: "project", label: "Files" },
        }),
      );
      return { items, note: items.length ? undefined : "This team has no projects you can see." };
    }
    if (view === "project") {
      if (!parent) throw new AppError("Pick a project first.");
      const r = await call<{
        files?: { key: string; name: string; last_modified?: string }[];
      }>(ctx, `/projects/${enc(parent)}/files`);
      const items = (r.files ?? []).map(
        (f): AppItem => ({
          id: f.key,
          title: f.name,
          meta: [ago(f.last_modified)].filter((m): m is string => !!m),
          url: nodeUrl(f.key),
          opens: { view: "frames", label: "Frames" },
          actions: [COMMENT],
          context: true,
        }),
      );
      return { items, note: items.length ? undefined : "No files in this project." };
    }
    if (view === "open") {
      const q = query?.trim();
      if (!q) return { items: [], note: "Paste a Figma file or design link, or a file key." };
      const ref = parseFigmaRef(q);
      if (!ref)
        return {
          items: [],
          note: "That isn't a Figma link. Copy it from Share → Copy link, or paste the file key.",
        };
      return frames(ctx, ref.key, ref.node);
    }
    if (view === "frames") {
      if (!parent) throw new AppError("Pick a file first.");
      return frames(ctx, splitId(parent).key);
    }
    if (view === "comments") {
      if (!parent) throw new AppError("Pick a file first.");
      const key = splitId(parent).key;
      const all = await comments(ctx, key);
      const replies = new Map<string, number>();
      for (const c of all)
        if (c.parent_id) replies.set(c.parent_id, (replies.get(c.parent_id) ?? 0) + 1);
      const top = all
        .filter((c) => !c.parent_id)
        .sort(
          (a, b) =>
            Number(!!a.resolved_at) - Number(!!b.resolved_at) ||
            Date.parse(b.created_at ?? "") - Date.parse(a.created_at ?? ""),
        );
      return {
        items: top.map((c) => commentItem(key, c, replies.get(c.id) ?? 0)),
        note: top.length ? undefined : "No comments on this file.",
      };
    }
    throw new AppError(`Figma has no list called ${view}.`);
  },

  async context(ctx, id) {
    const { key, node, comment } = splitId(id);
    if (comment) return commentContext(ctx, key, comment);
    if (node) return frameContext(ctx, key, node);
    return fileContext(ctx, key);
  },

  async act(ctx, action, id, input) {
    const message = need(input, "message", action === "reply" ? "Reply" : "Comment");
    if (action === "reply") {
      const ref = id ? splitId(id) : null;
      if (!ref?.comment) throw new AppError("Pick a comment to reply to.");
      await call(ctx, `/files/${enc(ref.key)}/comments`, {
        method: "POST",
        json: { message, comment_id: ref.comment },
      });
      return { message: "Reply posted" };
    }
    if (action === "comment") {
      let key = id ? splitId(id).key : undefined;
      if (!key) {
        const ref = parseFigmaRef(need(input, "file", "File link or key"));
        if (!ref) throw new AppError("That isn't a Figma link or file key.");
        key = ref.key;
      }
      await call(ctx, `/files/${enc(key)}/comments`, { method: "POST", json: { message } });
      return { message: "Comment posted" };
    }
    throw new AppError("Figma can't do that.");
  },
};
