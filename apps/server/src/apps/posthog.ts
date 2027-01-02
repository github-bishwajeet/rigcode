import type { AppItem } from "@rigcode/contracts";
import { ago, appJson, need } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

type Group = {
  properties?: { key?: string; operator?: string; value?: unknown; type?: string }[];
  rollout_percentage?: number | null;
  variant?: string | null;
};

type Flag = {
  id: number;
  key: string;
  name?: string;
  active?: boolean;
  deleted?: boolean;
  filters?: {
    groups?: Group[];
    multivariate?: { variants?: { key: string; rollout_percentage?: number }[] } | null;
    payloads?: Record<string, unknown>;
  };
  created_at?: string;
  updated_at?: string;
};

type Insight = {
  id: number;
  short_id?: string;
  name?: string | null;
  derived_name?: string | null;
  description?: string | null;
  query?: unknown;
  filters?: Record<string, unknown>;
  last_modified_at?: string;
  saved?: boolean;
};

type Page<T> = { results?: T[] };

/** The HogQL query API's answer: rows of values, in the order of `columns`. */
type QueryResult = { columns?: string[]; results?: unknown[][] };

/**
 * The app's address. People often paste the ingestion host (us.i.posthog.com) from their
 * snippet; the REST API lives on the app host, so that's mapped back. RIG_POSTHOG_API: tests.
 */
function host(ctx: AppCtx) {
  const raw = ctx.env.RIG_POSTHOG_API ?? (ctx.creds.host?.trim() || "https://us.posthog.com");
  return raw
    .replace(/\/+$/, "")
    .replace(/^(https:\/\/(?:us|eu))\.i\.posthog\.com$/, "$1.posthog.com");
}

const call = <T>(ctx: AppCtx, path: string, init?: RequestInit & { json?: unknown }) =>
  appJson<T>(ctx, "PostHog", `${host(ctx)}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${ctx.creds.token ?? ""}` },
  });

/** The saved project, or else the first one the key can see. */
async function project(ctx: AppCtx): Promise<string> {
  const p = ctx.creds.project?.trim();
  if (p) return encodeURIComponent(p);
  const page = await call<Page<{ id: number }>>(ctx, "/api/projects/?limit=1");
  const first = page?.results?.[0]?.id;
  if (first === undefined) throw new AppError("This PostHog key can't see any project.");
  return String(first);
}

// ---------- Feature flags ----------

/** "100%", "30%", "3 conditions" or "2 variants", for the list. */
function rollout(f: Flag): string {
  const groups = f.filters?.groups ?? [];
  const variants = f.filters?.multivariate?.variants ?? [];
  if (variants.length) return `${variants.length} variants`;
  if (groups.length > 1) return `${groups.length} conditions`;
  const g = groups[0];
  const pct = g?.rollout_percentage ?? 100;
  return g?.properties?.length ? `${pct}% of matching users` : `${pct}%`;
}

function flagItem(f: Flag, base: string, pid: string): AppItem {
  const on = !!f.active;
  return {
    id: `flag:${f.id}`,
    title: f.key,
    subtitle: f.name || undefined,
    meta: [rollout(f), ago(f.updated_at ?? f.created_at)].filter((m): m is string => !!m),
    url: `${base}/project/${pid}/feature_flags/${f.id}`,
    badge: { text: on ? "on" : "off", tone: on ? "good" : "neutral" },
    actions: [
      on
        ? { id: "off", label: "Turn off", confirm: `Turn off ${f.key} for everyone?` }
        : { id: "on", label: "Turn on" },
    ],
    context: true,
  };
}

function condition(g: Group, i: number): string {
  const props = (g.properties ?? [])
    .map((p) => `${p.key} ${p.operator ?? "exact"} ${JSON.stringify(p.value)}`)
    .join(" and ");
  return `${i + 1}. ${props || "Everyone"}: ${g.rollout_percentage ?? 100}%${g.variant ? ` (variant ${g.variant})` : ""}`;
}

export function flagText(f: Flag, url: string): string {
  const variants = f.filters?.multivariate?.variants ?? [];
  const lines = [
    `PostHog feature flag \`${f.key}\`${f.name ? `: ${f.name}` : ""}`,
    url,
    "",
    `Status: ${f.active ? "on" : "off"}`,
    "",
    "Release conditions:",
    ...(f.filters?.groups ?? []).map(condition),
  ];
  if (variants.length)
    lines.push(
      "",
      "Variants:",
      ...variants.map((v) => `- ${v.key}: ${v.rollout_percentage ?? 0}%`),
    );
  const k = JSON.stringify(f.key);
  lines.push(
    "",
    "Checking it in code:",
    "```js",
    variants.length
      ? `// Browser (posthog-js)\nposthog.getFeatureFlag(${k}) // variant key, or undefined\n// React\nuseFeatureFlagVariantKey(${k})\n// Node (posthog-node)\nawait client.getFeatureFlag(${k}, distinctId)`
      : `// Browser (posthog-js)\nposthog.isFeatureEnabled(${k})\n// React\nuseFeatureFlagEnabled(${k})\n// Node (posthog-node)\nawait client.isFeatureEnabled(${k}, distinctId)`,
    "```",
    "In the browser, flags load asynchronously: wrap first-page checks in posthog.onFeatureFlags(() => …).",
  );
  return lines.join("\n");
}

// ---------- Insights ----------

function insightUrl(base: string, pid: string, i: Insight) {
  return `${base}/project/${pid}/insights/${i.short_id ?? i.id}`;
}

/** The kind of chart, from the query (trends, funnels, SQL) or the older filters. */
function insightKind(i: Insight): string | undefined {
  const q = i.query as { kind?: string; source?: { kind?: string } } | undefined;
  const kind = q?.source?.kind ?? q?.kind ?? (i.filters?.insight as string | undefined);
  if (!kind) return undefined;
  return kind
    .replace(/Query$/, "")
    .replace(/^HogQL$/, "SQL")
    .toLowerCase();
}

function insightItem(i: Insight, base: string, pid: string): AppItem {
  return {
    id: `insight:${i.id}`,
    title: i.name || i.derived_name || "Untitled insight",
    subtitle: i.description || undefined,
    meta: [insightKind(i), ago(i.last_modified_at)].filter((m): m is string => !!m),
    url: insightUrl(base, pid, i),
    context: true,
  };
}

/** Long queries are cut so a huge dashboard query doesn't flood the composer. */
function block(value: unknown, max = 6000): string {
  const s = JSON.stringify(value, null, 2) ?? "";
  return s.length > max ? `${s.slice(0, max)}\n… (cut)` : s;
}

export function insightText(i: Insight, url: string): string {
  const lines = [`PostHog insight: ${i.name || i.derived_name || "Untitled insight"}`, url];
  if (i.description) lines.push("", i.description);
  const hasQuery = i.query && typeof i.query === "object";
  const hasFilters = i.filters && Object.keys(i.filters).length > 0;
  if (hasQuery) lines.push("", "Query:", "```json", block(i.query), "```");
  else if (hasFilters) lines.push("", "Filters:", "```json", block(i.filters), "```");
  return lines.join("\n");
}

// ---------- Events ----------

/**
 * Events come from the HogQL query API (POST /api/projects/:id/query/): the old /events/ list
 * is deprecated and slow on PostHog Cloud. Values go in as placeholders, never spliced in.
 */
const EVENTS_SQL =
  "SELECT uuid, event, distinct_id, timestamp, properties.$current_url FROM events" +
  " WHERE timestamp > now() - INTERVAL 30 DAY{filter} ORDER BY timestamp DESC LIMIT 30";

const EVENT_SQL =
  "SELECT uuid, event, distinct_id, timestamp, properties FROM events" +
  " WHERE uuid = {uuid} AND timestamp >= toDateTime({after}) AND timestamp <= toDateTime({before})" +
  " LIMIT 1";

function hogql(ctx: AppCtx, pid: string, query: string, values: Record<string, string>) {
  return call<QueryResult>(ctx, `/api/projects/${pid}/query/`, {
    method: "POST",
    json: { query: { kind: "HogQLQuery", query, values } },
  });
}

/** "YYYY-MM-DD HH:MM:SS" in UTC, which HogQL's toDateTime reads. */
function sqlTime(t: number) {
  return new Date(t).toISOString().slice(0, 19).replace("T", " ");
}

export function eventText(row: unknown[]): string {
  const [, event, distinctId, timestamp, props] = row;
  let properties: unknown = props;
  if (typeof props === "string") {
    try {
      properties = JSON.parse(props);
    } catch {}
  }
  return [
    `PostHog event \`${String(event)}\``,
    `Person: ${String(distinctId)}`,
    `Time: ${String(timestamp)}`,
    "",
    "Properties:",
    "```json",
    block(properties, 8000),
    "```",
  ].join("\n");
}

/** "flag:12" → ["flag", "12"], the rest made safe for a URL path. */
function split(id: string): [string, string] {
  const i = id.indexOf(":");
  if (i < 0) return ["", ""];
  const kind = id.slice(0, i);
  const rest = id.slice(i + 1);
  return [kind, kind === "event" ? rest : encodeURIComponent(rest)];
}

// ---------- The connector ----------

export const posthog: AppConnector = {
  id: "posthog",
  label: "PostHog",
  description:
    "Feature flags, saved insights and the latest events. Flip a flag or hand a metric to the agent.",
  category: "Analytics",
  auth: "token",
  fields: [
    {
      key: "token",
      label: "Personal API key",
      secret: true,
      placeholder: "phx_…",
      help: "With read access to feature flags, insights, queries, projects and user, and write access to feature flags.",
    },
    {
      key: "host",
      label: "PostHog address",
      optional: true,
      placeholder: "https://us.posthog.com",
      help: "https://eu.posthog.com for the EU region, or your own address if self-hosted.",
    },
    {
      key: "project",
      label: "Project ID",
      optional: true,
      placeholder: "12345",
      help: "The number in your PostHog URL after /project/. Leave empty for your first project.",
    },
  ],
  helpUrl: "https://us.posthog.com/settings/user-api-keys",
  views: [
    {
      id: "flags",
      label: "Feature flags",
      searchable: true,
      placeholder: "Search flags",
      actions: [
        {
          id: "new-flag",
          label: "New flag",
          fields: [
            { key: "key", label: "Key", placeholder: "new-checkout" },
            { key: "name", label: "Description", optional: true },
            { key: "rollout", label: "Rollout %", value: "100" },
          ],
        },
      ],
    },
    { id: "insights", label: "Insights", searchable: true, placeholder: "Search insights" },
    { id: "events", label: "Events", searchable: true, placeholder: "Event name" },
  ],

  async verify(ctx) {
    const me = await call<{ first_name?: string; last_name?: string; email?: string }>(
      ctx,
      "/api/users/@me/",
    );
    // A wrong project ID would otherwise only show up later, on every list.
    if (ctx.creds.project?.trim()) await call(ctx, `/api/projects/${await project(ctx)}/`);
    const name = [me?.first_name, me?.last_name].filter(Boolean).join(" ");
    if (name && me?.email) return `${name} (${me.email})`;
    return name || me?.email || null;
  },

  async list(ctx, view, { query }) {
    const pid = await project(ctx);
    const base = host(ctx);
    const q = query?.trim() ?? "";
    if (view === "flags") {
      const page = await call<Page<Flag>>(
        ctx,
        `/api/projects/${pid}/feature_flags/?limit=50${q ? `&search=${encodeURIComponent(q)}` : ""}`,
      );
      const flags = (page?.results ?? []).filter((f) => !f.deleted);
      return {
        items: flags.map((f) => flagItem(f, base, pid)),
        note: flags.length ? undefined : q ? "No flags match." : "No feature flags yet.",
      };
    }
    if (view === "insights") {
      const page = await call<Page<Insight>>(
        ctx,
        `/api/projects/${pid}/insights/?saved=true&limit=30&order=-last_modified_at${q ? `&search=${encodeURIComponent(q)}` : ""}`,
      );
      const insights = page?.results ?? [];
      return {
        items: insights.map((i) => insightItem(i, base, pid)),
        note: insights.length ? undefined : q ? "No insights match." : "No saved insights yet.",
      };
    }
    const res = await hogql(
      ctx,
      pid,
      EVENTS_SQL.replace("{filter}", q ? " AND event ILIKE {q}" : ""),
      q ? { q: `%${q}%` } : {},
    );
    const rows = res?.results ?? [];
    return {
      items: rows.map((r): AppItem => {
        const [uuid, event, distinctId, timestamp, url] = r.map((v) =>
          v === null || v === undefined ? "" : String(v),
        );
        return {
          // The time narrows the lookup when the agent asks for it, events being stored by day.
          id: `event:${uuid}@${timestamp}`,
          title: event ?? "",
          subtitle: url || undefined,
          meta: [distinctId, ago(timestamp)].filter((m): m is string => !!m),
          context: true,
        };
      }),
      note: rows.length
        ? undefined
        : q
          ? "No events match in the last 30 days."
          : "No events in the last 30 days.",
    };
  },

  async context(ctx, id) {
    const pid = await project(ctx);
    const base = host(ctx);
    const [kind, rest] = split(id);
    if (kind === "flag") {
      const f = await call<Flag>(ctx, `/api/projects/${pid}/feature_flags/${rest}/`);
      return flagText(f, `${base}/project/${pid}/feature_flags/${f.id}`);
    }
    if (kind === "insight") {
      const i = await call<Insight>(ctx, `/api/projects/${pid}/insights/${rest}/`);
      return insightText(i, insightUrl(base, pid, i));
    }
    const at = rest.indexOf("@");
    const t = Date.parse(decodeURIComponent(rest.slice(at + 1)));
    if (kind !== "event" || at <= 0 || !Number.isFinite(t))
      throw new AppError("PostHog couldn't find that.");
    // A day either side, so the project's time zone can't make us miss it.
    const res = await hogql(ctx, pid, EVENT_SQL, {
      uuid: decodeURIComponent(rest.slice(0, at)),
      after: sqlTime(t - 86_400_000),
      before: sqlTime(t + 86_400_000),
    });
    const row = res?.results?.[0];
    if (!row) throw new AppError("PostHog couldn't find that event. It may be older than a month.");
    return eventText(row);
  },

  async act(ctx, action, id, input) {
    const pid = await project(ctx);
    const base = host(ctx);
    if (action === "new-flag") {
      const key = need(input, "key", "Key");
      if (!/^[A-Za-z0-9_-]{1,400}$/.test(key))
        throw new AppError("Use only letters, numbers, - and _ in the key.");
      const pct = Number((input.rollout ?? "").trim() || "100");
      if (!Number.isFinite(pct) || pct < 0 || pct > 100)
        throw new AppError("Rollout must be a number from 0 to 100.");
      await call<Flag>(ctx, `/api/projects/${pid}/feature_flags/`, {
        method: "POST",
        json: {
          key,
          name: input.name?.trim() ?? "",
          active: true,
          filters: { groups: [{ properties: [], rollout_percentage: pct }] },
        },
      });
      return { message: `Created ${key}` };
    }
    if (action === "on" || action === "off") {
      const [kind, fid] = split(id ?? "");
      if (kind !== "flag") throw new AppError("Pick a flag first.");
      const f = await call<Flag>(ctx, `/api/projects/${pid}/feature_flags/${fid}/`, {
        method: "PATCH",
        json: { active: action === "on" },
      });
      return {
        message: action === "on" ? `Turned on ${f.key}` : `Turned off ${f.key}`,
        item: flagItem(f, base, pid),
      };
    }
    throw new AppError("PostHog can't do that.");
  },
};
