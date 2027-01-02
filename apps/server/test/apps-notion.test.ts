import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addApp, appAction, appContext, appsState, appView } from "../src/apps/index.js";
import { notionId } from "../src/apps/notion.js";

type Seen = { url: string; init: RequestInit };

function fakeFetch(handler: (url: string, init: RequestInit) => [number, unknown]) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    const [status, body] = handler(url, init ?? {});
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { f, seen };
}

const body = (s: Seen | undefined) => JSON.parse(String(s?.init.body));

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rig-apps-notion-"));
  prev = process.env.RIG_DATA_DIR;
  process.env.RIG_DATA_DIR = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const API = "https://notion.test/v1";
const env = { RIG_NOTION_API: API };
const PAGE = "1a2b3c4d-0000-4000-8000-00000000abcd";
const DB = "2b2b3c4d-0000-4000-8000-00000000abcd";
const ROW = "3c2b3c4d-0000-4000-8000-00000000abcd";
const rt = (plain_text: string, annotations = {}) => ({ plain_text, annotations });
const titleProp = (t: string) => ({ Name: { type: "title", title: [rt(t)] } });

const page = {
  object: "page",
  id: PAGE,
  url: "https://www.notion.so/Spec-1a2b3c4d00004000800000000000abcd",
  parent: { type: "workspace" },
  last_edited_time: new Date().toISOString(),
  properties: titleProp("Spec"),
};
const database = {
  object: "database",
  id: DB,
  url: "https://www.notion.so/db",
  parent: { type: "page_id", page_id: PAGE },
  title: [rt("Tasks")],
};
const row = {
  object: "page",
  id: ROW,
  url: "https://www.notion.so/row",
  parent: { type: "database_id", database_id: DB },
  properties: {
    ...titleProp("Fix login"),
    Status: { type: "status", status: { name: "In progress" } },
    Tags: { type: "multi_select", multi_select: [{ name: "bug" }, { name: "web" }] },
    Done: { type: "checkbox", checkbox: false },
  },
};
const block = (id: string, type: string, data: object, has_children = false) => ({
  id,
  type,
  has_children,
  [type]: data,
});

function notionApi(url: string): [number, unknown] {
  const path = url.slice(API.length);
  if (path === "/users/me") return [200, { name: "Rig", bot: { workspace_name: "Acme" } }];
  if (path === "/search") return [200, { results: [page, database] }];
  if (path === `/databases/${DB}/query`) return [200, { results: [row] }];
  if (path === `/pages/${PAGE}`) return [200, page];
  if (path === `/pages/${ROW}`) return [200, row];
  if (path === "/pages") return [200, { ...page, id: "new", url: "https://www.notion.so/new" }];
  if (path === "/comments") return [200, { object: "comment" }];
  if (path.startsWith(`/blocks/${PAGE}/children?`)) {
    if (!path.includes("start_cursor"))
      return [
        200,
        {
          results: [
            block("h", "heading_1", { rich_text: [rt("Goal")] }),
            block("p", "paragraph", { rich_text: [rt("Make "), rt("login", { bold: true })] }),
            block("b", "bulleted_list_item", { rich_text: [rt("one")] }, true),
            block("n1", "numbered_list_item", { rich_text: [rt("first")] }),
            block("n2", "numbered_list_item", { rich_text: [rt("second")] }),
          ],
          has_more: true,
          next_cursor: "c2",
        },
      ];
    return [
      200,
      {
        results: [
          block("t", "to_do", { rich_text: [rt("ship")], checked: true }),
          block("c", "code", {
            rich_text: [rt("const a = 1;\nconst b = 2;")],
            language: "typescript",
          }),
          block("q", "quote", { rich_text: [rt("wise")] }),
          block("co", "callout", { rich_text: [rt("careful")], icon: { emoji: "⚠️" } }),
          block("d", "divider", {}),
        ],
        has_more: false,
      },
    ];
  }
  if (path.startsWith("/blocks/b/children"))
    return [200, { results: [block("bc", "bulleted_list_item", { rich_text: [rt("nested")] })] }];
  if (path.startsWith(`/blocks/${ROW}/children`))
    return [200, { results: [block("r", "paragraph", { rich_text: [rt("Steps")] })] }];
  if (path === `/blocks/${PAGE}/children`) return [200, { results: [] }];
  return [404, { message: "not found" }];
}

describe("Notion", () => {
  it("reads page ids from links and UUIDs", () => {
    expect(
      notionId("https://www.notion.so/acme/Cafe-Plan-1a2b3c4d00004000800000000000abcd?pvs=4"),
    ).toBe(PAGE);
    expect(notionId(PAGE)).toBe(PAGE);
    expect(notionId("https://www.notion.so/acme/db?p=1a2b3c4d00004000800000000000abcd")).toBe(PAGE);
    expect(notionId("not a page")).toBeNull();
  });

  it("checks the secret before saving it", async () => {
    const { f, seen } = fakeFetch(notionApi);
    const s = await addApp("notion", { token: "ntn_secret" }, { fetch: f, env });
    expect(s.apps.find((a) => a.id === "notion")).toMatchObject({
      added: true,
      account: "Rig in Acme",
    });
    const h = new Headers(seen[0]?.init.headers);
    expect(seen[0]?.url).toBe(`${API}/users/me`);
    expect(h.get("authorization")).toBe("Bearer ntn_secret");
    expect(h.get("notion-version")).toBe("2022-06-28");
  });

  it("doesn't save a secret Notion refuses", async () => {
    const { f } = fakeFetch(() => [401, { message: "API token is invalid." }]);
    await expect(addApp("notion", { token: "bad" }, { fetch: f, env })).rejects.toThrow(
      /refused the sign-in/,
    );
    expect(appsState().apps.find((a) => a.id === "notion")?.added).toBe(false);
  });

  it("searches pages and databases, and opens a database's rows", async () => {
    const { f, seen } = fakeFetch(notionApi);
    await addApp("notion", { token: "t" }, { fetch: f, env });
    const recent = await appView("notion", "search", {}, { fetch: f, env });
    expect(body(seen.at(-1))).toEqual({
      page_size: 30,
      sort: { timestamp: "last_edited_time", direction: "descending" },
    });
    await appView("notion", "search", { query: "spec" }, { fetch: f, env });
    expect(body(seen.at(-1)).query).toBe("spec");
    expect(recent.items[0]).toMatchObject({
      id: PAGE,
      title: "Spec",
      subtitle: "Page",
      context: true,
    });
    expect(recent.items[0]?.actions?.map((a) => a.id)).toEqual(["append", "comment"]);
    expect(recent.items[1]).toMatchObject({
      id: DB,
      title: "Tasks",
      subtitle: "Database",
      opens: { view: "rows", label: "Rows" },
    });

    const rows = await appView("notion", "rows", { parent: DB }, { fetch: f, env });
    expect(seen.at(-1)?.url).toBe(`${API}/databases/${DB}/query`);
    expect(rows.items[0]).toMatchObject({ id: ROW, title: "Fix login", subtitle: "Database row" });
  });

  it("writes a page out as Markdown, following pages of blocks and nested children", async () => {
    const { f } = fakeFetch(notionApi);
    await addApp("notion", { token: "t" }, { fetch: f, env });
    const { text } = await appContext("notion", PAGE, { fetch: f, env });
    expect(text).toBe(
      [
        "Notion page: Spec",
        page.url,
        "",
        "# Goal",
        "",
        "Make **login**",
        "",
        "- one",
        "  - nested",
        "1. first",
        "2. second",
        "- [x] ship",
        "",
        "```typescript\nconst a = 1;\nconst b = 2;\n```",
        "",
        "> wise",
        "",
        "> ⚠️ careful",
        "",
        "---",
      ].join("\n"),
    );
  });

  it("includes a database row's properties", async () => {
    const { f } = fakeFetch(notionApi);
    await addApp("notion", { token: "t" }, { fetch: f, env });
    const { text } = await appContext("notion", ROW, { fetch: f, env });
    expect(text).toContain("- Status: In progress");
    expect(text).toContain("- Tags: bug, web");
    expect(text).toContain("- Done: no");
    expect(text).toContain("Steps");
  });

  it("adds to a page, comments and creates a page", async () => {
    const { f, seen } = fakeFetch(notionApi);
    await addApp("notion", { token: "t" }, { fetch: f, env });

    await appAction("notion", "append", PAGE, { text: "One\n\nTwo" }, { fetch: f, env });
    expect(seen.at(-1)?.url).toBe(`${API}/blocks/${PAGE}/children`);
    expect(seen.at(-1)?.init.method).toBe("PATCH");
    const children = body(seen.at(-1)).children;
    expect(children).toHaveLength(2);
    expect(children[1]).toEqual({
      object: "block",
      type: "paragraph",
      paragraph: { rich_text: [{ type: "text", text: { content: "Two" } }] },
    });

    await appAction("notion", "comment", PAGE, { text: "Looks good" }, { fetch: f, env });
    expect(seen.at(-1)?.url).toBe(`${API}/comments`);
    expect(body(seen.at(-1))).toEqual({
      parent: { page_id: PAGE },
      rich_text: [{ type: "text", text: { content: "Looks good" } }],
    });

    const made = await appAction(
      "notion",
      "new-page",
      undefined,
      { parent: page.url, title: "Notes", content: "Hello" },
      { fetch: f, env },
    );
    expect(made.url).toBe("https://www.notion.so/new");
    expect(seen.at(-1)?.url).toBe(`${API}/pages`);
    const sent = body(seen.at(-1));
    expect(sent.parent).toEqual({ page_id: PAGE });
    expect(sent.properties.title.title[0].text.content).toBe("Notes");
    expect(sent.children[0].paragraph.rich_text[0].text.content).toBe("Hello");
  });
});
