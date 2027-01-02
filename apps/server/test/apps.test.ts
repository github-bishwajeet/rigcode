import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addApp,
  appAction,
  appContext,
  appsState,
  appView,
  removeApp,
  setExistingUser,
} from "../src/apps/index.js";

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
  dir = mkdtempSync(join(tmpdir(), "rig-apps-"));
  prev = process.env.RIG_DATA_DIR;
  process.env.RIG_DATA_DIR = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const env = { RIG_SENTRY_API: "https://sentry.test" };
const issue = {
  id: "42",
  shortId: "WEB-7",
  title: "TypeError: x is undefined",
  culprit: "app/login.ts in submit",
  permalink: "https://acme.sentry.io/issues/42/",
  level: "error",
  count: "12",
  userCount: 3,
  lastSeen: new Date().toISOString(),
  project: { slug: "web" },
};

describe("Apps catalog", () => {
  it("starts with nothing added and lists every app", () => {
    const { apps } = appsState();
    expect(apps.filter((a) => a.added)).toEqual([]);
    expect(apps.map((a) => a.id)).toContain("sentry");
    expect(apps.map((a) => a.id)).toContain("github");
    // Drive waits on a paid Google review (apps/index.ts).
    expect(apps.map((a) => a.id)).not.toContain("google-drive");
  });

  it("keeps GitHub in the rail for someone who used Rig before Apps", () => {
    setExistingUser(() => true);
    try {
      expect(appsState().apps.find((a) => a.id === "github")?.added).toBe(true);
    } finally {
      setExistingUser(() => false);
    }
  });

  it("adds a builtin app without fields, and removes it", async () => {
    let s = await addApp("github", undefined);
    expect(s.apps.find((a) => a.id === "github")?.added).toBe(true);
    s = removeApp("github");
    expect(s.apps.find((a) => a.id === "github")?.added).toBe(false);
  });
});

describe("Sentry", () => {
  it("checks the token before saving it, and never returns it", async () => {
    const { f, seen } = fakeFetch(() => [200, { name: "Acme", slug: "acme" }]);
    const s = await addApp("sentry", { token: "sntryu_secret", org: "acme" }, { fetch: f, env });
    const entry = s.apps.find((a) => a.id === "sentry");
    expect(entry).toMatchObject({ added: true, connected: true, account: "Acme" });
    expect(JSON.stringify(s)).not.toContain("sntryu_secret");
    expect(seen[0]?.url).toBe("https://sentry.test/api/0/organizations/acme/");
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe("Bearer sntryu_secret");
    expect(statSync(join(dir, "apps.json")).mode & 0o777).toBe(0o600);
  });

  it("doesn't save a token Sentry refuses", async () => {
    const { f } = fakeFetch(() => [401, { detail: "Invalid token" }]);
    await expect(
      addApp("sentry", { token: "bad", org: "acme" }, { fetch: f, env }),
    ).rejects.toThrow(/refused the sign-in/);
    expect(appsState().apps.find((a) => a.id === "sentry")?.added).toBe(false);
  });

  it("lists unresolved issues, writes one out for the agent, and resolves it", async () => {
    const { f, seen } = fakeFetch((url, init) => {
      if (url.endsWith("/organizations/acme/")) return [200, { name: "Acme" }];
      if (url.includes("/events/latest/"))
        return [
          200,
          {
            entries: [
              {
                type: "exception",
                data: {
                  values: [
                    {
                      type: "TypeError",
                      value: "x is undefined",
                      stacktrace: {
                        frames: [
                          { filename: "node_modules/lib.js", function: "run", lineNo: 1 },
                          {
                            filename: "app/login.ts",
                            function: "submit",
                            lineNo: 10,
                            inApp: true,
                            context: [[10, "  return x.name;"]],
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
            tags: [{ key: "release", value: "1.2.3" }],
          },
        ];
      if (url.includes("/issues/42/")) return [200, issue];
      if (init.method === "PUT") return [200, { status: "resolved" }];
      return [200, [issue]];
    });
    await addApp("sentry", { token: "t", org: "acme" }, { fetch: f, env });
    const list = await appView("sentry", "unresolved", { query: "login" }, { fetch: f, env });
    expect(list.items[0]).toMatchObject({
      id: "42",
      title: "TypeError: x is undefined",
      badge: { text: "error", tone: "bad" },
    });
    expect(list.items[0]?.meta).toContain("12 events");
    expect(decodeURIComponent(seen.at(-1)?.url ?? "")).toContain("query=is:unresolved login");

    const { text } = await appContext("sentry", "42", { fetch: f, env });
    expect(text).toContain("Sentry issue WEB-7");
    expect(text).toContain("at submit (app/login.ts:10)");
    expect(text).toContain("return x.name;");
    expect(text).not.toContain("node_modules/lib.js");
    expect(text).toContain("release: 1.2.3");

    const done = await appAction("sentry", "resolve", "42", {}, { fetch: f, env });
    expect(done).toMatchObject({ removed: true });
    const put = seen.at(-1);
    expect(put?.url).toBe("https://sentry.test/api/0/organizations/acme/issues/?id=42");
    expect(JSON.parse(String(put?.init.body))).toEqual({ status: "resolved" });
  });

  it("needs a sign-in before listing", async () => {
    await expect(appView("sentry", "unresolved", {})).rejects.toThrow(/Connect Sentry/);
  });
});
