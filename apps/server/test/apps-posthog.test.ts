import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addApp, appAction, appContext, appsState, appView } from "../src/apps/index.js";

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
  dir = mkdtempSync(join(tmpdir(), "rig-apps-posthog-"));
  prev = process.env.RIG_DATA_DIR;
  process.env.RIG_DATA_DIR = dir;
});
afterEach(() => {
  if (prev === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const API = "https://posthog.test";
const env = { RIG_POSTHOG_API: API };
const flag = {
  id: 7,
  key: "new-checkout",
  name: "New checkout",
  active: true,
  filters: { groups: [{ properties: [], rollout_percentage: 30 }] },
  updated_at: new Date().toISOString(),
};
const insight = {
  id: 9,
  short_id: "AbC123",
  name: "Signups",
  description: "Weekly signups",
  query: { kind: "InsightVizNode", source: { kind: "TrendsQuery", series: [{ event: "signup" }] } },
};

function posthogApi(url: string, init: RequestInit): [number, unknown] {
  if (url.endsWith("/api/users/@me/"))
    return [200, { first_name: "Ada", last_name: "L", email: "ada@example.com" }];
  if (url.includes("/api/projects/?limit=1")) return [200, { results: [{ id: 42 }] }];
  if (url.endsWith("/api/projects/42/")) return [200, { id: 42, name: "Web" }];
  if (url.includes("/feature_flags/7/"))
    return init.method === "PATCH"
      ? [200, { ...flag, active: body({ url, init }).active }]
      : [200, flag];
  if (url.includes("/feature_flags/"))
    return init.method === "POST" ? [201, { ...flag, id: 8 }] : [200, { results: [flag] }];
  if (url.includes("/insights/9/")) return [200, insight];
  if (url.includes("/insights/")) return [200, { results: [insight] }];
  if (url.endsWith("/query/")) {
    const q = body({ url, init }).query;
    if (q.values.uuid)
      return [
        200,
        {
          results: [
            ["u-1", "$pageview", "user-1", "2026-12-31T10:00:00Z", '{"$current_url":"/pricing"}'],
          ],
        },
      ];
    return [200, { results: [["u-1", "$pageview", "user-1", "2026-12-31T10:00:00Z", "/pricing"]] }];
  }
  return [404, {}];
}

describe("PostHog", () => {
  it("checks the key with the current user before saving it", async () => {
    const { f, seen } = fakeFetch(posthogApi);
    const s = await addApp("posthog", { token: "phx_secret" }, { fetch: f, env });
    expect(s.apps.find((a) => a.id === "posthog")).toMatchObject({
      added: true,
      account: "Ada L (ada@example.com)",
    });
    expect(seen[0]?.url).toBe(`${API}/api/users/@me/`);
    expect(new Headers(seen[0]?.init.headers).get("authorization")).toBe("Bearer phx_secret");
    expect(JSON.stringify(s)).not.toContain("phx_secret");
  });

  it("doesn't save a key PostHog refuses", async () => {
    const { f } = fakeFetch(() => [401, { detail: "Invalid key" }]);
    await expect(addApp("posthog", { token: "bad" }, { fetch: f, env })).rejects.toThrow(
      /refused the sign-in/,
    );
    expect(appsState().apps.find((a) => a.id === "posthog")?.added).toBe(false);
  });

  it("lists flags in the first project, writes one out, and turns it off and creates one", async () => {
    const { f, seen } = fakeFetch(posthogApi);
    await addApp("posthog", { token: "t" }, { fetch: f, env });
    const list = await appView("posthog", "flags", { query: "checkout" }, { fetch: f, env });
    expect(seen.at(-1)?.url).toBe(`${API}/api/projects/42/feature_flags/?limit=50&search=checkout`);
    expect(list.items[0]).toMatchObject({
      id: "flag:7",
      title: "new-checkout",
      subtitle: "New checkout",
      badge: { text: "on", tone: "good" },
      url: `${API}/project/42/feature_flags/7`,
    });
    expect(list.items[0]?.meta).toContain("30%");
    expect(list.items[0]?.actions?.map((a) => a.id)).toEqual(["off"]);

    const { text } = await appContext("posthog", "flag:7", { fetch: f, env });
    expect(text).toContain("`new-checkout`");
    expect(text).toContain("1. Everyone: 30%");
    expect(text).toContain('posthog.isFeatureEnabled("new-checkout")');

    const off = await appAction("posthog", "off", "flag:7", {}, { fetch: f, env });
    expect(seen.at(-1)?.url).toBe(`${API}/api/projects/42/feature_flags/7/`);
    expect(seen.at(-1)?.init.method).toBe("PATCH");
    expect(body(seen.at(-1))).toEqual({ active: false });
    expect(off.item?.badge).toEqual({ text: "off", tone: "neutral" });

    await appAction(
      "posthog",
      "new-flag",
      undefined,
      { key: "beta", rollout: "25" },
      { fetch: f, env },
    );
    expect(seen.at(-1)?.init.method).toBe("POST");
    expect(body(seen.at(-1))).toEqual({
      key: "beta",
      name: "",
      active: true,
      filters: { groups: [{ properties: [], rollout_percentage: 25 }] },
    });
    await expect(
      appAction("posthog", "new-flag", undefined, { key: "bad key" }, { fetch: f, env }),
    ).rejects.toThrow(/letters, numbers/);
  });

  it("uses the saved project, and lists insights with their query", async () => {
    const { f, seen } = fakeFetch((url, init) =>
      posthogApi(url.replace("/projects/5/", "/projects/42/"), init),
    );
    await addApp("posthog", { token: "t", project: "5" }, { fetch: f, env });
    const list = await appView("posthog", "insights", {}, { fetch: f, env });
    expect(seen.at(-1)?.url).toContain("/api/projects/5/insights/?saved=true");
    expect(list.items[0]).toMatchObject({
      id: "insight:9",
      title: "Signups",
      subtitle: "Weekly signups",
      url: `${API}/project/5/insights/AbC123`,
    });
    expect(list.items[0]?.meta).toContain("trends");
    const { text } = await appContext("posthog", "insight:9", { fetch: f, env });
    expect(text).toContain("PostHog insight: Signups");
    expect(text).toContain('"kind": "TrendsQuery"');
  });

  it("finds events with a HogQL query and writes out their properties", async () => {
    const { f, seen } = fakeFetch(posthogApi);
    await addApp("posthog", { token: "t" }, { fetch: f, env });
    const list = await appView("posthog", "events", { query: "page" }, { fetch: f, env });
    const sent = body(seen.at(-1)).query;
    expect(seen.at(-1)?.url).toBe(`${API}/api/projects/42/query/`);
    expect(sent.kind).toBe("HogQLQuery");
    expect(sent.query).toContain("event ILIKE {q}");
    expect(sent.values).toEqual({ q: "%page%" });
    expect(list.items[0]).toMatchObject({
      title: "$pageview",
      subtitle: "/pricing",
      context: true,
    });
    expect(list.items[0]?.meta?.[0]).toBe("user-1");

    const { text } = await appContext("posthog", list.items[0]?.id ?? "", { fetch: f, env });
    expect(body(seen.at(-1)).query.values).toMatchObject({
      uuid: "u-1",
      after: "2026-12-30 10:00:00",
      before: "2027-01-01 10:00:00",
    });
    expect(text).toContain("PostHog event `$pageview`");
    expect(text).toContain('"$current_url": "/pricing"');
  });
});
