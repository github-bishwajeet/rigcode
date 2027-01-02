import type { AppItem } from "@rigcode/contracts";
import { ago, appJson, need } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

type RichText = {
  plain_text?: string;
  href?: string | null;
  annotations?: { bold?: boolean; italic?: boolean; strikethrough?: boolean; code?: boolean };
};

type Parent = { type?: string; page_id?: string; database_id?: string; block_id?: string };

type Prop = { type: string; [key: string]: unknown };

type NPage = {
  object: "page";
  id: string;
  url?: string;
  last_edited_time?: string;
  parent?: Parent;
  archived?: boolean;
  in_trash?: boolean;
  properties?: Record<string, Prop>;
};

type NDatabase = {
  object: "database";
  id: string;
  url?: string;
  last_edited_time?: string;
  parent?: Parent;
  title?: RichText[];
  archived?: boolean;
  in_trash?: boolean;
};

type Block = {
  id: string;
  type: string;
  has_children?: boolean;
  [key: string]: unknown;
};

type List<T> = { results?: T[]; has_more?: boolean; next_cursor?: string | null };

/** The API version these calls are written against; Notion changes shapes between versions. */
const VERSION = "2022-06-28";
/** Enough for a long spec, and a cap on requests (Notion allows about three a second). */
const MAX_BLOCKS = 300;
/** Children of children, and no deeper. */
const MAX_DEPTH = 2;
/** Notion's limit on one rich text item. */
const TEXT_LIMIT = 2000;

const base = (ctx: AppCtx) =>
  (ctx.env.RIG_NOTION_API ?? "https://api.notion.com/v1").replace(/\/+$/, "");

const call = <T>(ctx: AppCtx, path: string, init?: RequestInit & { json?: unknown }) =>
  appJson<T>(ctx, "Notion", `${base(ctx)}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${ctx.creds.token ?? ""}`,
      "notion-version": VERSION,
    },
  });

/**
 * A page id from what people paste: a notion.so link (the id is the last 32 hex digits of the
 * path, after the title; a peeked page has it in ?p=), a dashed UUID or the bare 32 digits.
 */
export function notionId(input: string): string | null {
  const s = input.trim();
  let candidate = s;
  try {
    const u = new URL(s);
    const p = u.searchParams.get("p");
    candidate = p && /^[0-9a-f]{32}$/i.test(p) ? p : (u.pathname.split("/").pop() ?? "");
  } catch {}
  const m = candidate.replace(/-/g, "").match(/[0-9a-f]{32}$/i);
  if (!m) return null;
  const h = m[0].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------- Reading ----------

export function richText(rt: RichText[] | undefined): string {
  return (rt ?? [])
    .map((t) => {
      let s = t.plain_text ?? "";
      if (!s) return "";
      const a = t.annotations ?? {};
      if (a.code) s = `\`${s}\``;
      if (a.bold) s = `**${s}**`;
      if (a.italic) s = `*${s}*`;
      if (a.strikethrough) s = `~~${s}~~`;
      if (t.href) s = `[${s}](${t.href})`;
      return s;
    })
    .join("");
}

const plain = (rt: RichText[] | undefined) => (rt ?? []).map((t) => t.plain_text ?? "").join("");

function pageTitle(p: NPage): string {
  const title = Object.values(p.properties ?? {}).find((v) => v.type === "title");
  return plain(title?.title as RichText[] | undefined).trim() || "Untitled";
}

/** A property's value as one line of text, or "" when it's empty. */
function propText(p: Prop): string {
  const v = p[p.type] as unknown;
  switch (p.type) {
    case "title":
    case "rich_text":
      return plain(v as RichText[]);
    case "number":
      return v === null || v === undefined ? "" : String(v);
    case "select":
    case "status":
      return (v as { name?: string } | null)?.name ?? "";
    case "multi_select":
      return ((v as { name?: string }[]) ?? []).map((o) => o.name).join(", ");
    case "date": {
      const d = v as { start?: string; end?: string | null } | null;
      return d?.start ? (d.end ? `${d.start} → ${d.end}` : d.start) : "";
    }
    case "checkbox":
      return v ? "yes" : "no";
    case "url":
    case "email":
    case "phone_number":
    case "created_time":
    case "last_edited_time":
      return typeof v === "string" ? v : "";
    case "people":
      return ((v as { name?: string }[]) ?? []).map((u) => u.name ?? "someone").join(", ");
    case "relation": {
      const n = ((v as unknown[]) ?? []).length;
      return n ? `${n} linked` : "";
    }
    case "unique_id": {
      const u = v as { prefix?: string | null; number?: number } | null;
      return u?.number !== undefined ? `${u.prefix ? `${u.prefix}-` : ""}${u.number}` : "";
    }
    case "formula": {
      const f = v as { type?: string; [k: string]: unknown } | null;
      const out = f?.type ? f[f.type] : undefined;
      if (out && typeof out === "object") return (out as { start?: string }).start ?? "";
      return out === null || out === undefined ? "" : String(out);
    }
    default:
      return "";
  }
}

/** The text of a block's own line in Markdown, without its children. */
function blockLine(b: Block, numbered: number): string | null {
  const data = (b[b.type] ?? {}) as {
    rich_text?: RichText[];
    checked?: boolean;
    language?: string;
    icon?: { emoji?: string };
    title?: string;
    url?: string;
    caption?: RichText[];
    expression?: string;
    cells?: RichText[][];
    external?: { url?: string };
    file?: { url?: string };
  };
  const text = richText(data.rich_text);
  switch (b.type) {
    case "paragraph":
      return text;
    case "heading_1":
      return `# ${text}`;
    case "heading_2":
      return `## ${text}`;
    case "heading_3":
      return `### ${text}`;
    case "bulleted_list_item":
    case "toggle":
      return `- ${text}`;
    case "numbered_list_item":
      return `${numbered}. ${text}`;
    case "to_do":
      return `- [${data.checked ? "x" : " "}] ${text}`;
    case "code":
      return `\`\`\`${data.language && data.language !== "plain text" ? data.language : ""}\n${plain(data.rich_text)}\n\`\`\``;
    case "quote":
      return `> ${text.replace(/\n/g, "\n> ")}`;
    case "callout":
      return `> ${data.icon?.emoji ? `${data.icon.emoji} ` : ""}${text.replace(/\n/g, "\n> ")}`;
    case "divider":
      return "---";
    case "equation":
      return `$$${data.expression ?? ""}$$`;
    case "child_page":
      return `Subpage: ${data.title ?? "Untitled"}`;
    case "child_database":
      return `Database: ${data.title ?? "Untitled"}`;
    case "table_row":
      return `| ${(data.cells ?? []).map((c) => plain(c)).join(" | ")} |`;
    case "bookmark":
    case "embed":
    case "link_preview":
      return data.url ? `<${data.url}>` : null;
    case "image":
    case "file":
    case "pdf":
    case "video": {
      const url = data.external?.url ?? data.file?.url;
      const caption = plain(data.caption) || b.type;
      return url ? `[${caption}](${url})` : null;
    }
    default:
      return null;
  }
}

const TIGHT = new Set(["bulleted_list_item", "numbered_list_item", "to_do", "toggle", "table_row"]);

/**
 * A page's blocks as Markdown. Pages inside the page aren't followed (they're their own page),
 * nesting stops at MAX_DEPTH, and reading stops at MAX_BLOCKS so a huge page can't run on.
 */
async function renderBlocks(ctx: AppCtx, id: string): Promise<{ text: string; cut: boolean }> {
  let count = 0;
  let cut = false;
  // Tight lines (list items, table rows, nested blocks) sit together; the rest get a blank line.
  const out: { text: string; tight: boolean }[] = [];

  async function walk(parent: string, depth: number) {
    let cursor: string | undefined;
    let n = 0;
    let prevType = "";
    do {
      const page = await call<List<Block>>(
        ctx,
        `/blocks/${parent}/children?page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      for (const b of page?.results ?? []) {
        if (count >= MAX_BLOCKS) {
          cut = true;
          return;
        }
        count++;
        n = b.type === "numbered_list_item" ? (prevType === b.type ? n + 1 : 1) : 0;
        prevType = b.type;
        const line = blockLine(b, n);
        const indent = "  ".repeat(depth);
        const tight = depth > 0 || TIGHT.has(b.type);
        if (line !== null) out.push({ text: line.replace(/^/gm, indent), tight });
        const opens = b.type !== "child_page" && b.type !== "child_database";
        if (b.has_children && opens) {
          if (depth < MAX_DEPTH) await walk(b.id, depth + 1);
          else cut = true;
        }
      }
      cursor = page?.has_more ? (page.next_cursor ?? undefined) : undefined;
    } while (cursor && count < MAX_BLOCKS);
    if (cursor) cut = true;
  }

  await walk(id, 0);
  const text = out
    .map((l, i) => (i === 0 ? "" : l.tight && out[i - 1]?.tight ? "\n" : "\n\n") + l.text)
    .join("")
    .trim();
  return { text, cut };
}

// ---------- Writing ----------

/** Text cut into rich text items Notion accepts. */
function textItems(s: string) {
  const items = [];
  for (let i = 0; i < s.length; i += TEXT_LIMIT)
    items.push({ type: "text", text: { content: s.slice(i, i + TEXT_LIMIT) } });
  return items;
}

/** Each blank-line-separated part becomes a paragraph. */
function paragraphs(s: string) {
  return s
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => ({ object: "block", type: "paragraph", paragraph: { rich_text: textItems(p) } }));
}

/** Notion takes at most 100 blocks per request. */
async function append(ctx: AppCtx, id: string, blocks: unknown[]) {
  for (let i = 0; i < blocks.length; i += 100)
    await call(ctx, `/blocks/${id}/children`, {
      method: "PATCH",
      json: { children: blocks.slice(i, i + 100) },
    });
}

// ---------- Items ----------

const PAGE_ACTIONS = [
  {
    id: "append",
    label: "Add to page",
    fields: [{ key: "text", label: "Text", kind: "textarea" as const }],
  },
  {
    id: "comment",
    label: "Comment",
    fields: [{ key: "text", label: "Comment", kind: "textarea" as const }],
  },
];

function pageItem(p: NPage): AppItem {
  const parent = p.parent?.type;
  return {
    id: p.id,
    title: pageTitle(p),
    subtitle: parent === "database_id" ? "Database row" : parent === "page_id" ? "Subpage" : "Page",
    meta: [ago(p.last_edited_time) && `edited ${ago(p.last_edited_time)}`].filter(
      (m): m is string => !!m,
    ),
    url: p.url,
    actions: PAGE_ACTIONS,
    context: true,
  };
}

function databaseItem(d: NDatabase): AppItem {
  return {
    id: d.id,
    title: plain(d.title).trim() || "Untitled database",
    subtitle: "Database",
    meta: [ago(d.last_edited_time) && `edited ${ago(d.last_edited_time)}`].filter(
      (m): m is string => !!m,
    ),
    url: d.url,
    opens: { view: "rows", label: "Rows" },
  };
}

const SHARE_NOTE =
  "Rig only sees pages shared with your integration. In Notion, open a page, then ••• → Connections, and add it.";

// ---------- The connector ----------

export const notion: AppConnector = {
  id: "notion",
  label: "Notion",
  description:
    "Search your pages and databases, hand a spec to the agent, and add notes or comments. Pages must be shared with your integration.",
  category: "Docs",
  auth: "token",
  fields: [
    {
      key: "token",
      label: "Internal integration secret",
      secret: true,
      placeholder: "ntn_…",
      help: "Create an internal integration, then share pages with it (••• → Connections).",
    },
  ],
  helpUrl: "https://www.notion.so/profile/integrations",
  views: [
    {
      id: "search",
      label: "Search",
      searchable: true,
      placeholder: "Search pages",
      actions: [
        {
          id: "new-page",
          label: "New page",
          fields: [
            {
              key: "parent",
              label: "Parent page",
              placeholder: "https://www.notion.so/… or page ID",
              help: "A page shared with the integration. The new page goes inside it.",
            },
            { key: "title", label: "Title" },
            { key: "content", label: "Content", kind: "textarea", optional: true },
          ],
        },
      ],
    },
    { id: "rows", label: "Rows", nested: true },
  ],

  async verify(ctx) {
    const me = await call<{ name?: string; bot?: { workspace_name?: string } }>(ctx, "/users/me");
    const ws = me?.bot?.workspace_name;
    if (me?.name && ws) return `${me.name} in ${ws}`;
    return me?.name ?? ws ?? null;
  },

  async list(ctx, view, { query, parent }) {
    if (view === "rows") {
      const id = parent ? notionId(parent) : null;
      if (!id) throw new AppError("Open a database first.");
      const res = await call<List<NPage>>(ctx, `/databases/${id}/query`, {
        method: "POST",
        json: {
          page_size: 50,
          sorts: [{ timestamp: "last_edited_time", direction: "descending" }],
        },
      });
      const rows = (res?.results ?? []).filter((p) => !p.archived && !p.in_trash);
      return { items: rows.map(pageItem), note: rows.length ? undefined : "No rows yet." };
    }
    const q = query?.trim();
    const res = await call<List<NPage | NDatabase>>(ctx, "/search", {
      method: "POST",
      json: {
        ...(q ? { query: q } : {}),
        page_size: 30,
        sort: { timestamp: "last_edited_time", direction: "descending" },
      },
    });
    const found = (res?.results ?? []).filter((r) => !r.archived && !r.in_trash);
    return {
      items: found.map((r) => (r.object === "database" ? databaseItem(r) : pageItem(r))),
      note: found.length ? undefined : q ? `Nothing matches. ${SHARE_NOTE}` : SHARE_NOTE,
    };
  },

  async context(ctx, id) {
    const pid = notionId(id);
    if (!pid) throw new AppError("Notion couldn't find that page.");
    const page = await call<NPage>(ctx, `/pages/${pid}`);
    const lines = [`Notion page: ${pageTitle(page)}`];
    if (page.url) lines.push(page.url);
    if (page.parent?.type === "database_id") {
      const props = Object.entries(page.properties ?? {})
        .filter(([, p]) => p.type !== "title")
        .map(([name, p]) => [name, propText(p)] as const)
        .filter(([, v]) => v);
      if (props.length) lines.push("", ...props.map(([name, v]) => `- ${name}: ${v}`));
    }
    const { text, cut } = await renderBlocks(ctx, pid);
    if (text) lines.push("", text);
    if (cut) lines.push("", "(The page goes on; open it in Notion for the rest.)");
    return lines.join("\n");
  },

  async act(ctx, action, id, input) {
    if (action === "new-page") {
      const parent = notionId(need(input, "parent", "Parent page"));
      if (!parent) throw new AppError("Paste a Notion page link or ID as the parent.");
      const title = need(input, "title", "Title");
      const blocks = paragraphs(input.content ?? "");
      const page = await call<NPage>(ctx, "/pages", {
        method: "POST",
        json: {
          parent: { page_id: parent },
          properties: { title: { title: textItems(title) } },
          children: blocks.slice(0, 100),
        },
      });
      if (blocks.length > 100) await append(ctx, page.id, blocks.slice(100));
      return { message: `Created ${title}`, url: page.url };
    }
    const pid = id ? notionId(id) : null;
    if (!pid) throw new AppError("Pick a page first.");
    const text = need(input, "text", action === "comment" ? "Comment" : "Text");
    if (action === "append") {
      await append(ctx, pid, paragraphs(text));
      return { message: "Added to the page" };
    }
    if (action === "comment") {
      await call(ctx, "/comments", {
        method: "POST",
        json: { parent: { page_id: pid }, rich_text: textItems(text) },
      });
      return { message: "Commented" };
    }
    throw new AppError("Notion can't do that.");
  },
};
