import type { AppItem } from "@rigcode/contracts";
import { ago, appJson } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

type Issue = {
  id: string;
  shortId: string;
  title: string;
  culprit?: string;
  permalink?: string;
  level?: string;
  count?: string;
  userCount?: number;
  lastSeen?: string;
  firstSeen?: string;
  status?: string;
  project?: { slug?: string; name?: string };
};

type Frame = {
  filename?: string;
  absPath?: string;
  function?: string;
  lineNo?: number;
  colNo?: number;
  inApp?: boolean;
  context?: [number, string][];
};

type Event = {
  eventID?: string;
  message?: string;
  dateCreated?: string;
  tags?: { key: string; value: string }[];
  entries?: {
    type: string;
    data?: {
      values?: { type?: string; value?: string; stacktrace?: { frames?: Frame[] } }[];
    };
  }[];
};

/** sentry.io by default; self-hosted and EU accounts set their own address. RIG_SENTRY_API: tests. */
function base(ctx: AppCtx) {
  const host = ctx.env.RIG_SENTRY_API ?? (ctx.creds.host?.trim() || "https://sentry.io");
  return `${host.replace(/\/+$/, "")}/api/0`;
}

function org(ctx: AppCtx) {
  const o = ctx.creds.org?.trim();
  if (!o) throw new AppError("Add your Sentry organization slug in Apps.");
  return encodeURIComponent(o);
}

const get = <T>(ctx: AppCtx, path: string, init?: RequestInit & { json?: unknown }) =>
  appJson<T>(ctx, "Sentry", `${base(ctx)}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${ctx.creds.token ?? ""}` },
  });

const ACTIONS = [
  { id: "resolve", label: "Resolve" },
  {
    id: "ignore",
    label: "Archive",
    confirm: "Archive this issue? It comes back if it gets worse.",
  },
];

export function sentryItem(i: Issue): AppItem {
  const events = Number(i.count ?? 0);
  return {
    id: i.id,
    title: i.title,
    subtitle: i.culprit || undefined,
    meta: [
      i.shortId,
      i.project?.slug,
      `${events} ${events === 1 ? "event" : "events"}`,
      i.userCount ? `${i.userCount} ${i.userCount === 1 ? "user" : "users"}` : undefined,
      ago(i.lastSeen),
    ].filter((m): m is string => !!m),
    url: i.permalink,
    badge: i.level
      ? {
          text: i.level,
          tone:
            i.level === "fatal" || i.level === "error"
              ? "bad"
              : i.level === "warning"
                ? "warn"
                : "neutral",
        }
      : undefined,
    actions: ACTIONS,
    context: true,
  };
}

/** The latest event's exception and stack, the in-app frames first, as Markdown. */
export function eventText(issue: Issue, event: Event | null): string {
  const lines = [
    `Sentry issue ${issue.shortId}: ${issue.title}`,
    issue.permalink ? issue.permalink : "",
    "",
    [
      issue.project?.slug && `Project: ${issue.project.slug}`,
      issue.culprit && `Where: ${issue.culprit}`,
      issue.count && `Events: ${issue.count}`,
      issue.userCount && `Users: ${issue.userCount}`,
      issue.firstSeen && `First seen: ${issue.firstSeen}`,
      issue.lastSeen && `Last seen: ${issue.lastSeen}`,
    ]
      .filter(Boolean)
      .join("\n"),
  ];
  const exceptions = event?.entries?.find((e) => e.type === "exception")?.data?.values ?? [];
  for (const ex of exceptions) {
    lines.push("", `${ex.type ?? "Error"}: ${ex.value ?? ""}`.trim());
    const frames = [...(ex.stacktrace?.frames ?? [])].reverse(); // innermost first
    const shown = frames.filter((f) => f.inApp).slice(0, 12);
    const list = shown.length ? shown : frames.slice(0, 8);
    if (list.length) lines.push("```");
    for (const f of list) {
      lines.push(
        `  at ${f.function ?? "?"} (${f.filename ?? f.absPath ?? "?"}${f.lineNo ? `:${f.lineNo}` : ""}${f.colNo ? `:${f.colNo}` : ""})`,
      );
      const line = f.context?.find(([n]) => n === f.lineNo)?.[1];
      if (line) lines.push(`      ${line.trim()}`);
    }
    if (list.length) lines.push("```");
  }
  if (!exceptions.length && event?.message) lines.push("", event.message);
  const tags = event?.tags?.filter((t) =>
    ["environment", "release", "browser", "os", "runtime", "url", "transaction"].includes(t.key),
  );
  if (tags?.length) lines.push("", tags.map((t) => `${t.key}: ${t.value}`).join("\n"));
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export const sentry: AppConnector = {
  id: "sentry",
  label: "Sentry",
  description:
    "Errors from your apps, with stack traces to hand to the agent. Resolve or archive them here.",
  category: "Errors",
  auth: "token",
  fields: [
    {
      key: "token",
      label: "Auth token",
      secret: true,
      placeholder: "sntryu_…",
      help: "A personal token with event:write, project:read and org:read.",
    },
    { key: "org", label: "Organization slug", placeholder: "acme" },
    {
      key: "host",
      label: "Sentry address",
      optional: true,
      placeholder: "https://sentry.io",
      help: "Only for self-hosted Sentry or the EU region (https://de.sentry.io).",
    },
  ],
  helpUrl: "https://sentry.io/settings/account/api/auth-tokens/",
  views: [
    { id: "unresolved", label: "Unresolved", searchable: true, placeholder: "Search issues" },
    { id: "mine", label: "Assigned to me", searchable: true, placeholder: "Search issues" },
    { id: "new", label: "New today" },
  ],

  async verify(ctx) {
    const o = await get<{ name?: string; slug?: string }>(ctx, `/organizations/${org(ctx)}/`);
    return o?.name ?? o?.slug ?? null;
  },

  async list(ctx, view, { query }) {
    const filter =
      view === "mine"
        ? "is:unresolved assigned:me"
        : view === "new"
          ? "is:unresolved firstSeen:-24h"
          : "is:unresolved";
    const q = encodeURIComponent(`${filter} ${query?.trim() ?? ""}`.trim());
    const issues = await get<Issue[]>(
      ctx,
      `/organizations/${org(ctx)}/issues/?query=${q}&statsPeriod=14d&sort=date&limit=25`,
    );
    return {
      items: (issues ?? []).map(sentryItem),
      note: issues?.length
        ? undefined
        : view === "mine"
          ? "Nothing assigned to you."
          : "No unresolved issues.",
    };
  },

  async context(ctx, id) {
    const issue = await get<Issue>(
      ctx,
      `/organizations/${org(ctx)}/issues/${encodeURIComponent(id)}/`,
    );
    let event: Event | null = null;
    try {
      event = await get<Event>(
        ctx,
        `/organizations/${org(ctx)}/issues/${encodeURIComponent(id)}/events/latest/`,
      );
    } catch {
      // No event stored (old issue): the summary still helps.
    }
    return eventText(issue, event);
  },

  async act(ctx, action, id) {
    if (!id) throw new AppError("Pick an issue first.");
    const status = action === "resolve" ? "resolved" : action === "ignore" ? "ignored" : null;
    if (!status) throw new AppError("Sentry can't do that.");
    await get(ctx, `/organizations/${org(ctx)}/issues/?id=${encodeURIComponent(id)}`, {
      method: "PUT",
      json: { status },
    });
    return { message: status === "resolved" ? "Resolved" : "Archived", removed: true };
  },
};
