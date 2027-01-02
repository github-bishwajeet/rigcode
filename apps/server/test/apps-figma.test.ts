import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeTree, parseFigmaRef } from "../src/apps/figma.js";
import { addApp, appAction, appContext, appView } from "../src/apps/index.js";

type Seen = { url: string; init: RequestInit };

function fakeFetch(handler: (url: string, init: RequestInit) => [number, unknown]) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, init: init ?? {} });
    const [status, body] = handler(url, init ?? {});
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { f, seen };
}

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rig-apps-figma-"));
  prev = process.env.RIG_DATA_DIR;
  process.env.RIG_DATA_DIR = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const API = "https://figma.test/v1";
const env = { RIG_FIGMA_API: API };
const TOKEN = "figd_secret_token";
const KEY = "AbCdEf1234567890";

const file = {
  name: "App",
  lastModified: new Date().toISOString(),
  document: {
    id: "0:0",
    name: "Document",
    type: "DOCUMENT",
    children: [
      {
        id: "0:1",
        name: "Screens",
        type: "CANVAS",
        children: [
          {
            id: "1:2",
            name: "Login",
            type: "FRAME",
            absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
          },
          {
            id: "1:3",
            name: "Signup",
            type: "FRAME",
            absoluteBoundingBox: { x: 400, y: 0, width: 375.4, height: 812 },
          },
          { id: "1:9", name: "Hidden", type: "FRAME", visible: false },
        ],
      },
      {
        id: "0:2",
        name: "Components",
        type: "CANVAS",
        children: [
          {
            id: "5:1",
            name: "Button",
            type: "COMPONENT",
            absoluteBoundingBox: { x: 0, y: 0, width: 120, height: 40 },
          },
        ],
      },
    ],
  },
};

const loginNode = {
  id: "1:2",
  name: "Login",
  type: "FRAME",
  absoluteBoundingBox: { x: 0, y: 0, width: 375, height: 812 },
  layoutMode: "VERTICAL",
  paddingTop: 24,
  paddingRight: 16,
  paddingBottom: 24,
  paddingLeft: 16,
  itemSpacing: 12,
  counterAxisAlignItems: "CENTER",
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
  cornerRadius: 8,
  children: [
    {
      id: "1:4",
      name: "Title",
      type: "TEXT",
      characters: "Welcome back",
      style: { fontFamily: "Inter", fontSize: 24, fontWeight: 700, lineHeightPx: 32 },
      fills: [{ type: "SOLID", color: { r: 0.0667, g: 0.0667, b: 0.0667, a: 1 } }],
      absoluteBoundingBox: { x: 16, y: 24, width: 343, height: 32 },
    },
    {
      id: "1:5",
      name: "Primary",
      type: "INSTANCE",
      componentId: "5:1",
      absoluteBoundingBox: { x: 16, y: 68, width: 343, height: 40 },
      fills: [{ type: "SOLID", color: { r: 0, g: 0.4, b: 1, a: 1 }, opacity: 0.5 }],
    },
    { id: "1:6", name: "Secret layer", type: "RECTANGLE", visible: false },
  ],
};

const IMG = "https://figma-alpha-api.s3.test/images/abc.png";

function figmaApi(extra?: (url: string, init: RequestInit) => [number, unknown] | undefined) {
  return fakeFetch((url, init) => {
    const more = extra?.(url, init);
    if (more) return more;
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, "");
    if (path === "/me") return [200, { handle: "ada", email: "ada@example.com" }];
    if (path === `/files/${KEY}`) return [200, file];
    if (path === `/files/${KEY}/nodes`)
      return [
        200,
        {
          name: "App",
          nodes: {
            [u.searchParams.get("ids") ?? ""]: {
              document: loginNode,
              components: { "5:1": { name: "Button/Primary" } },
            },
          },
        },
      ];
    if (path === `/images/${KEY}`) return [200, { err: null, images: { "1:2": IMG } }];
    return [404, { err: "Not found" }];
  });
}

describe("Figma links", () => {
  it("reads design, file, proto and branch links, node ids and bare keys", () => {
    expect(parseFigmaRef(`https://www.figma.com/design/${KEY}/App?node-id=1-2&t=x`)).toEqual({
      key: KEY,
      node: "1:2",
    });
    expect(parseFigmaRef(`https://www.figma.com/file/${KEY}/App?node-id=1%3A2`)).toEqual({
      key: KEY,
      node: "1:2",
    });
    expect(parseFigmaRef(`figma.com/proto/${KEY}/App?node-id=10-20&scaling=min`)).toEqual({
      key: KEY,
      node: "10:20",
    });
    expect(parseFigmaRef(`https://www.figma.com/design/${KEY}/branch/BrAnCh12345/App`)).toEqual({
      key: "BrAnCh12345",
    });
    expect(parseFigmaRef(KEY)).toEqual({ key: KEY });
    expect(parseFigmaRef("https://example.com/design/abc")).toBeNull();
    expect(parseFigmaRef("not a link")).toBeNull();
  });
});

describe("Figma", () => {
  it("checks the token with /me, sends it only in X-Figma-Token, and saves it", async () => {
    const { f, seen } = figmaApi();
    const s = await addApp("figma", { token: TOKEN }, { fetch: f, env });
    expect(s.apps.find((a) => a.id === "figma")).toMatchObject({
      added: true,
      connected: true,
      account: "ada",
    });
    expect(JSON.stringify(s)).not.toContain(TOKEN);
    expect(seen[0]?.url).toBe(`${API}/me`);
    expect(new Headers(seen[0]?.init.headers).get("x-figma-token")).toBe(TOKEN);
  });

  it("refuses a team ID that isn't one", async () => {
    const { f } = figmaApi();
    await expect(
      addApp("figma", { token: TOKEN, team: "acme" }, { fetch: f, env }),
    ).rejects.toThrow(/team ID/);
  });

  it("without a team ID, says where to add it", async () => {
    const { f, seen } = figmaApi();
    await addApp("figma", { token: TOKEN }, { fetch: f, env });
    const r = await appView("figma", "files", {}, { fetch: f, env });
    expect(r.items).toEqual([]);
    expect(r.note).toMatch(/team ID.*Open a file/);
    expect(seen).toHaveLength(1);
  });

  it("lists a team's projects and a project's files", async () => {
    const { f, seen } = figmaApi((url) => {
      if (url.endsWith("/teams/123/projects"))
        return [200, { projects: [{ id: 77, name: "Web" }] }];
      if (url.endsWith("/projects/77/files"))
        return [
          200,
          { files: [{ key: KEY, name: "App", last_modified: new Date().toISOString() }] },
        ];
    });
    await addApp(
      "figma",
      { token: TOKEN, team: "https://www.figma.com/files/team/123/Acme" },
      { fetch: f, env },
    );
    const projects = await appView("figma", "files", {}, { fetch: f, env });
    expect(projects.items[0]).toMatchObject({
      id: "77",
      title: "Web",
      opens: { view: "project" },
    });
    const files = await appView("figma", "project", { parent: "77" }, { fetch: f, env });
    expect(files.items[0]).toMatchObject({
      id: KEY,
      title: "App",
      url: `https://www.figma.com/design/${KEY}`,
      opens: { view: "frames" },
      context: true,
    });
    expect(files.items[0]?.meta).toEqual(["just now"]);
    expect(seen.at(-1)?.url).toBe(`${API}/projects/77/files`);
  });

  it("opens a file link as its top-level frames, the linked one first", async () => {
    const { f, seen } = figmaApi();
    await addApp("figma", { token: TOKEN }, { fetch: f, env });
    const r = await appView(
      "figma",
      "open",
      { query: `https://www.figma.com/design/${KEY}/App?node-id=1-3` },
      { fetch: f, env },
    );
    expect(seen.at(-1)?.url).toBe(`${API}/files/${KEY}?depth=2`);
    expect(r.items.map((i) => i.id)).toEqual([`${KEY}:1:3`, KEY, `${KEY}:1:2`, `${KEY}:5:1`]);
    expect(r.items[0]).toMatchObject({
      title: "Signup",
      subtitle: "Screens",
      meta: ["375×812"],
      url: `https://www.figma.com/design/${KEY}?node-id=1-3`,
      context: true,
    });
    expect(r.items[1]).toMatchObject({ opens: { view: "comments" } });
    expect(r.items[3]).toMatchObject({ subtitle: "Components", meta: ["120×40", "component"] });

    const frames = await appView("figma", "frames", { parent: KEY }, { fetch: f, env });
    expect(frames.items.map((i) => i.title)).toEqual(["App", "Login", "Signup", "Button"]);

    const bad = await appView("figma", "open", { query: "hello" }, { fetch: f, env });
    expect(bad.items).toEqual([]);
    expect(bad.note).toMatch(/isn't a Figma link/);
  });

  it("writes a frame out with a fresh render and its layers, without the token", async () => {
    const { f, seen } = figmaApi();
    await addApp("figma", { token: TOKEN }, { fetch: f, env });
    const { text } = await appContext("figma", `${KEY}:1:2`, { fetch: f, env });
    const urls = seen.map((s) => s.url);
    expect(urls).toContain(`${API}/files/${KEY}/nodes?ids=1%3A2&depth=6`);
    expect(urls).toContain(`${API}/images/${KEY}?ids=1%3A2&format=png&scale=2`);
    expect(text).toContain('Figma frame "Login" in file "App"');
    expect(text).toContain(`https://www.figma.com/design/${KEY}?node-id=1-2`);
    expect(text).toContain(IMG);
    expect(text).toMatch(/expires/);
    expect(text).toContain("auto-layout column, padding 24 16 24 16, gap 12, align center");
    expect(text).toContain("fill #FFFFFF");
    expect(text).toContain("radius 8");
    expect(text).toContain('"Welcome back"');
    expect(text).toContain("Inter 24px 700 line-height 32px");
    expect(text).toContain("color #111111");
    expect(text).toContain("instance of Button/Primary");
    expect(text).toContain("fill #0066FF 50%");
    expect(text).not.toContain("Secret layer");
    expect(text).not.toContain(TOKEN);
  });

  it("writes a file out as its pages and frames", async () => {
    const { f } = figmaApi();
    await addApp("figma", { token: TOKEN }, { fetch: f, env });
    const { text } = await appContext("figma", KEY, { fetch: f, env });
    expect(text).toContain('Figma file "App"');
    expect(text).toContain('Page "Screens"');
    expect(text).toContain(
      `FRAME "Login" 375×812: https://www.figma.com/design/${KEY}?node-id=1-2`,
    );
    expect(text).not.toContain("Hidden");
  });

  it("keeps a huge layer tree under the size cap", () => {
    const big = {
      id: "1:1",
      name: "Big",
      type: "FRAME",
      children: Array.from({ length: 40 }, (_, i) => ({
        id: `2:${i}`,
        name: `Row ${i}`,
        type: "FRAME",
        children: Array.from({ length: 40 }, (_, j) => ({
          id: `3:${i}:${j}`,
          name: `Cell ${j} with a fairly long name to fill the prompt`,
          type: "TEXT",
          characters: "x".repeat(150),
        })),
      })),
    };
    const out = nodeTree(big);
    expect(out.length).toBeLessThan(8200);
    expect(out).toMatch(/cut short/);
  });

  it("lists comments unresolved first, replies to one and comments on a file", async () => {
    const old = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const { f, seen } = figmaApi((url, init) => {
      if (url.endsWith(`/files/${KEY}/comments`) && init.method === "POST")
        return [200, { id: "9" }];
      if (url.endsWith(`/files/${KEY}/comments`))
        return [
          200,
          {
            comments: [
              {
                id: "1",
                message: "Done already",
                created_at: new Date().toISOString(),
                resolved_at: new Date().toISOString(),
                user: { handle: "bo" },
              },
              {
                id: "2",
                message: "Make the button bigger",
                created_at: old,
                user: { handle: "cy" },
                client_meta: { node_id: "1:5" },
              },
              { id: "3", parent_id: "2", message: "On it", user: { handle: "ada" } },
            ],
          },
        ];
    });
    await addApp("figma", { token: TOKEN }, { fetch: f, env });
    const r = await appView("figma", "comments", { parent: KEY }, { fetch: f, env });
    expect(r.items.map((i) => i.id)).toEqual([`${KEY}#2`, `${KEY}#1`]);
    expect(r.items[0]).toMatchObject({
      title: "Make the button bigger",
      subtitle: "cy",
      meta: ["3d ago", "1 reply"],
      url: `https://www.figma.com/design/${KEY}?node-id=1-5#2`,
    });
    expect(r.items[0]?.actions?.map((a) => a.id)).toEqual(["reply"]);
    expect(r.items[1]?.badge).toMatchObject({ text: "resolved" });

    const { text } = await appContext("figma", `${KEY}#2`, { fetch: f, env });
    expect(text).toContain("Make the button bigger");
    expect(text).toContain("Reply by ada: On it");

    const done = await appAction(
      "figma",
      "reply",
      `${KEY}#2`,
      { message: "Fixed" },
      { fetch: f, env },
    );
    expect(done.message).toBe("Reply posted");
    const post = seen.at(-1);
    expect(post?.url).toBe(`${API}/files/${KEY}/comments`);
    expect(post?.init.method).toBe("POST");
    expect(JSON.parse(String(post?.init.body))).toEqual({ message: "Fixed", comment_id: "2" });
    expect(new Headers(post?.init.headers).get("x-figma-token")).toBe(TOKEN);

    await appAction(
      "figma",
      "comment",
      undefined,
      { file: `https://www.figma.com/design/${KEY}/App`, message: "Looks good" },
      { fetch: f, env },
    );
    expect(JSON.parse(String(seen.at(-1)?.init.body))).toEqual({ message: "Looks good" });

    await expect(
      appAction("figma", "reply", `${KEY}#2`, { message: " " }, { fetch: f, env }),
    ).rejects.toThrow(/required/);
  });
});
