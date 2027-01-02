import { randomUUID } from "node:crypto";
import type { AppAction, AppItem } from "@rigcode/contracts";
import { googleApi, googleAuth, googleSignIn } from "./google-auth.js";
import { appJson, need } from "./http.js";
import { type AppConnector, type AppCtx, AppError } from "./types.js";

/** Read the calendars, and change events: RSVPs, new events, deleting your own. */
export const CALENDAR_SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.readonly",
];

const APP = "Google Calendar";
const DAY_MS = 86_400_000;

type When = { dateTime?: string; date?: string; timeZone?: string };
type Person = {
  email?: string;
  displayName?: string;
  self?: boolean;
  organizer?: boolean;
  optional?: boolean;
  resource?: boolean;
  responseStatus?: "needsAction" | "declined" | "tentative" | "accepted";
};

export type CalEvent = {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: When;
  end?: When;
  organizer?: Person;
  attendees?: Person[];
  conferenceData?: {
    entryPoints?: { entryPointType?: string; uri?: string; label?: string }[];
    conferenceSolution?: { name?: string };
  };
};

const events = (ctx: AppCtx) => `${googleApi(ctx)}/calendar/v3/calendars/primary/events`;

async function call<T>(ctx: AppCtx, url: string, init: RequestInit & { json?: unknown } = {}) {
  return appJson<T>(ctx, APP, url, {
    ...init,
    headers: { ...(init.headers as Record<string, string>), ...(await googleAuth(ctx)) },
  });
}

/** All-day dates are plain days; read them as local midnight, not UTC. */
function when(w: When | undefined): Date | null {
  if (w?.dateTime) return new Date(w.dateTime);
  if (w?.date) {
    const [y, m, d] = w.date.split("-").map(Number);
    return new Date(y ?? 0, (m ?? 1) - 1, d ?? 1);
  }
  return null;
}

const pad = (n: number) => String(n).padStart(2, "0");
/** Local "09:30", the same on every machine (no locale). */
export const clock = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Local "Mon, Jan 4". */
export const dayLabel = (d: Date) => `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}`;

/** "09:30–10:00", or "All day". */
export function timeRange(e: CalEvent): string {
  if (e.start?.date) {
    const s = when(e.start);
    const end = when(e.end);
    // The end date of an all-day event is the day after it ends.
    if (s && end && end.getTime() - s.getTime() > DAY_MS)
      return `All day, until ${dayLabel(new Date(end.getTime() - DAY_MS))}`;
    return "All day";
  }
  const s = when(e.start);
  const end = when(e.end);
  if (!s) return "";
  if (!end) return clock(s);
  const sameDay = s.toDateString() === end.toDateString();
  return `${clock(s)}–${sameDay ? "" : `${dayLabel(end)} `}${clock(end)}`;
}

/** The Meet, Zoom or other video link. */
export function videoLink(e: CalEvent): string | undefined {
  return (
    e.hangoutLink ??
    e.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ??
    e.location?.match(/https?:\/\/\S*(zoom\.us|teams\.microsoft\.com|meet\.google\.com)\S*/)?.[0]
  );
}

const RSVP: Record<string, string> = {
  accepted: "Going",
  declined: "Declined",
  tentative: "Maybe",
  needsAction: "Not answered",
};

const me = (e: CalEvent) => e.attendees?.find((a) => a.self);
const mine = (e: CalEvent) => !!e.organizer?.self;

function actions(e: CalEvent): AppAction[] {
  const out: AppAction[] = [];
  const self = me(e);
  if (self && !mine(e)) {
    if (self.responseStatus !== "accepted") out.push({ id: "accept", label: "Accept" });
    if (self.responseStatus !== "declined") out.push({ id: "decline", label: "Decline" });
  }
  if (mine(e))
    out.push({
      id: "delete",
      label: "Delete",
      destructive: true,
      confirm: e.attendees?.some((a) => !a.self)
        ? "Delete this event? Google tells the guests it's cancelled."
        : "Delete this event?",
    });
  return out;
}

export function calendarItem(e: CalEvent, opts: { withDay?: boolean; now?: number } = {}): AppItem {
  const now = opts.now ?? Date.now();
  const s = when(e.start);
  const end = when(e.end);
  const link = videoLink(e);
  const guests = e.attendees?.filter((a) => !a.resource).length ?? 0;
  const self = me(e);
  const range = timeRange(e);
  return {
    id: e.id,
    title: e.summary || "(No title)",
    subtitle:
      opts.withDay && s
        ? `${s.toDateString() === new Date(now).toDateString() ? "Today" : dayLabel(s)} · ${range}`
        : range,
    meta: [
      link?.replace(/^https?:\/\//, "").replace(/\?.*$/, ""),
      e.location && e.location !== link ? e.location : undefined,
      guests ? `${guests} ${guests === 1 ? "guest" : "guests"}` : undefined,
      mine(e) ? (guests > 1 ? "You organize" : undefined) : self && RSVP[self.responseStatus ?? ""],
    ].filter((m): m is string => !!m),
    url: e.htmlLink,
    badge:
      s && end && s.getTime() <= now && now < end.getTime() && !e.start?.date
        ? { text: "Now", tone: "good" }
        : self?.responseStatus === "needsAction" && !mine(e)
          ? { text: "Reply", tone: "warn" }
          : undefined,
    actions: actions(e),
    context: true,
  };
}

/** Calendar descriptions are HTML; the agent gets plain text. */
export function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<a [^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, (_m, href: string, text: string) =>
      text && text !== href ? `${text} (${href})` : href,
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const person = (p: Person) =>
  p.displayName && p.email ? `${p.displayName} <${p.email}>` : (p.displayName ?? p.email ?? "?");

export function eventText(e: CalEvent): string {
  const s = when(e.start);
  const link = videoLink(e);
  const lines = [
    `Calendar event: ${e.summary || "(No title)"}`,
    e.htmlLink ?? "",
    "",
    [
      s && `When: ${dayLabel(s)} ${s.getFullYear()}, ${timeRange(e)}`,
      e.location && `Where: ${e.location}`,
      link && `Video call: ${link}`,
      e.organizer && `Organizer: ${e.organizer.self ? "you" : person(e.organizer)}`,
    ]
      .filter(Boolean)
      .join("\n"),
  ];
  const guests = e.attendees?.filter((a) => !a.resource) ?? [];
  if (guests.length) {
    lines.push("", "Guests:");
    for (const a of guests)
      lines.push(
        `- ${person(a)}${a.self ? " (you)" : ""}${a.organizer ? " (organizer)" : ""}${a.optional ? " (optional)" : ""}: ${RSVP[a.responseStatus ?? ""] ?? "Not answered"}`,
      );
  }
  if (e.description) lines.push("", "Description:", stripHtml(e.description));
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "YYYY-MM-DDTHH:mm" from the form, in the local time zone (the server's is the user's). */
export function parseLocal(v: string): Date {
  const m = v.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) throw new AppError("Pick a start date and time.");
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  if (Number.isNaN(d.getTime())) throw new AppError("Pick a start date and time.");
  return d;
}

const EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

/** The body of a new event, from the "New event" form. */
export function newEventBody(input: Record<string, string>): {
  body: Record<string, unknown>;
  meet: boolean;
  guests: number;
} {
  const summary = need(input, "title", "Title");
  const start = parseLocal(need(input, "start", "Start"));
  const minutes = Number(input.duration?.trim() || "30");
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 24 * 60)
    throw new AppError("Duration is minutes, from 1 to 1440.");
  const end = new Date(start.getTime() + Math.round(minutes) * 60_000);
  const emails = (input.attendees ?? "")
    .split(/[\s,;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  const bad = emails.find((x) => !EMAIL.test(x));
  if (bad) throw new AppError(`“${bad}” isn't an email address.`);
  const meet = !/^(no|n|false|0)$/i.test(input.meet?.trim() || "yes");
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const body: Record<string, unknown> = {
    summary,
    start: { dateTime: start.toISOString(), timeZone },
    end: { dateTime: end.toISOString(), timeZone },
  };
  const description = input.description?.trim();
  if (description) body.description = description;
  if (emails.length) body.attendees = [...new Set(emails)].map((email) => ({ email }));
  if (meet)
    body.conferenceData = {
      createRequest: { requestId: randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } },
    };
  return { body, meet, guests: emails.length };
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

async function range(ctx: AppCtx, from: Date, to: Date): Promise<CalEvent[]> {
  const params = new URLSearchParams({
    timeMin: from.toISOString(),
    timeMax: to.toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "100",
  });
  const r = await call<{ items?: CalEvent[] }>(ctx, `${events(ctx)}?${params}`);
  return (r?.items ?? []).filter((e) => e.status !== "cancelled");
}

const eventUrl = (ctx: AppCtx, id: string) => `${events(ctx)}/${encodeURIComponent(id)}`;

export const googleCalendar: AppConnector = {
  id: "google-calendar",
  label: "Google Calendar",
  description:
    "Today's meetings and the week ahead. Reply to invites, add events, and prep with the agent.",
  category: "Calendar",
  auth: "oauth",
  fields: [],
  views: [
    {
      id: "today",
      label: "Today",
      actions: [
        {
          id: "new-event",
          label: "New event",
          fields: [
            { key: "title", label: "Title", placeholder: "Design review" },
            { key: "start", label: "Start", kind: "datetime" },
            { key: "duration", label: "Minutes", value: "30" },
            {
              key: "attendees",
              label: "Guests",
              optional: true,
              placeholder: "ana@example.com, li@example.com",
            },
            { key: "description", label: "Description", kind: "textarea", optional: true },
            { key: "meet", label: "Add a Google Meet link", value: "yes", help: "yes or no" },
          ],
        },
      ],
    },
    { id: "upcoming", label: "Upcoming" },
  ],

  signIn(ctx, done) {
    return googleSignIn(ctx, "google-calendar", CALENDAR_SCOPES, done);
  },

  async verify(ctx) {
    return ctx.creds.email ?? null;
  },

  async list(ctx, view) {
    const now = new Date();
    if (view === "upcoming") {
      const found = await range(ctx, now, new Date(now.getTime() + 7 * DAY_MS));
      return {
        items: found.map((e) => calendarItem(e, { withDay: true })),
        note: found.length ? undefined : "Nothing in the next 7 days.",
      };
    }
    const from = startOfDay(now);
    const to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1);
    const found = await range(ctx, from, to);
    return {
      items: found.map((e) => calendarItem(e)),
      note: found.length ? undefined : "Nothing on your calendar today.",
    };
  },

  async context(ctx, id) {
    return eventText(await call<CalEvent>(ctx, eventUrl(ctx, id)));
  },

  async act(ctx, action, id, input) {
    if (action === "new-event") {
      const { body, meet, guests } = newEventBody(input);
      const params = new URLSearchParams({ sendUpdates: guests ? "all" : "none" });
      if (meet) params.set("conferenceDataVersion", "1");
      const e = await call<CalEvent>(ctx, `${events(ctx)}?${params}`, {
        method: "POST",
        json: body,
      });
      const s = when(e.start);
      return {
        message: `Added “${e.summary ?? body.summary}”${s ? ` on ${dayLabel(s)} at ${clock(s)}` : ""}`,
        item: calendarItem(e),
      };
    }
    if (!id) throw new AppError("Pick an event first.");
    if (action === "accept" || action === "decline") {
      const e = await call<CalEvent>(ctx, eventUrl(ctx, id));
      if (!me(e)) throw new AppError("You aren't invited to this event.");
      const status = action === "accept" ? "accepted" : "declined";
      // Google replaces the whole guest list on a patch, so send it all back with your reply.
      const attendees = (e.attendees ?? []).map((a) =>
        a.self ? { ...a, responseStatus: status } : a,
      );
      const updated = await call<CalEvent>(ctx, `${eventUrl(ctx, id)}?sendUpdates=all`, {
        method: "PATCH",
        json: { attendees },
      });
      return {
        message: action === "accept" ? "Accepted" : "Declined",
        // The list it's in is unknown here: the day is shown unless it's today.
        item: calendarItem(updated, {
          withDay: when(updated.start)?.toDateString() !== new Date().toDateString(),
        }),
      };
    }
    if (action === "delete") {
      const e = await call<CalEvent>(ctx, eventUrl(ctx, id));
      if (!mine(e)) throw new AppError("Only the organizer can delete this event.");
      await call(ctx, `${eventUrl(ctx, id)}?sendUpdates=all`, { method: "DELETE" });
      return { message: "Deleted", removed: true };
    }
    throw new AppError("Google Calendar can't do that.");
  },
};
