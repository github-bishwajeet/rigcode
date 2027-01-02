import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelGoogleSignIn } from "../src/apps/google-auth.js";
import { clock } from "../src/apps/google-calendar.js";
import { appAction, appContext, appsState, appView, signInApp } from "../src/apps/index.js";
import { readApps, writeApps } from "../src/apps/store.js";

type Seen = { url: string; init: RequestInit };

/** A stand-in for Google: the handler answers each request; strings go back as is. */
function fakeFetch(handler: (url: string, init: RequestInit) => [number, unknown]) {
  const seen: Seen[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://")) throw new Error(`unexpected request to ${url}`);
    seen.push({ url, init: init ?? {} });
    const [status, body] = handler(url, init ?? {});
    return new Response(
      status === 204 ? null : typeof body === "string" ? body : JSON.stringify(body),
      { status },
    );
  }) as typeof fetch;
  return { f, seen };
}

const env = {
  RIG_GOOGLE_CLIENT_ID: "client-123.apps.googleusercontent.com",
  RIG_GOOGLE_CLIENT_SECRET: "client-secret",
  RIG_GOOGLE_DRIVE_CLIENT_ID: "drive-456.apps.googleusercontent.com",
  RIG_GOOGLE_DRIVE_CLIENT_SECRET: "drive-secret",
  RIG_GOOGLE_OAUTH: "https://oauth.test",
  RIG_GOOGLE_API: "https://google.test",
};

const idToken = (email: string) =>
  `e30.${Buffer.from(JSON.stringify({ email })).toString("base64url")}.sig`;

let dir: string;
let prev: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rig-apps-google-"));
  prev = process.env.RIG_DATA_DIR;
  process.env.RIG_DATA_DIR = dir;
});
afterEach(() => {
  cancelGoogleSignIn("google-drive");
  cancelGoogleSignIn("google-calendar");
  if (prev === undefined) delete process.env.RIG_DATA_DIR;
  else process.env.RIG_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

/** Signed in already, with a token that's good for an hour. */
function signedIn(id: "google-drive" | "google-calendar", expiresAt = Date.now() + 3_600_000) {
  writeApps({
    added: [id],
    creds: {
      [id]: {
        refreshToken: "refresh-1",
        client: id === "google-drive" ? "drive" : "default",
        accessToken: "access-1",
        expiresAt: String(expiresAt),
        email: "me@example.com",
      },
    },
    accounts: { [id]: "me@example.com" },
  });
}

const bodyOf = (s: Seen | undefined) => JSON.parse(String(s?.init.body));
const auth = (s: Seen | undefined) => new Headers(s?.init.headers).get("authorization");

describe("Google sign-in", () => {
  it("won't start without Rig's Google client", async () => {
    const { f } = fakeFetch(() => [500, {}]);
    await expect(
      signInApp("google-drive", () => {}, { fetch: f, env: { RIG_GOOGLE_DRIVE_CLIENT_ID: "" } }),
    ).rejects.toThrow(/isn't set up in this copy of Rig/);
  });

  it("opens Google with PKCE and state, refuses a wrong state, and saves the sign-in", async () => {
    const { f, seen } = fakeFetch((url) =>
      url === "https://oauth.test/token"
        ? [
            200,
            {
              access_token: "access-new",
              refresh_token: "refresh-new",
              expires_in: 3599,
              id_token: idToken("ana@example.com"),
            },
          ]
        : [404, {}],
    );
    let doneCalls = 0;
    const { url } = await signInApp("google-drive", () => doneCalls++, { fetch: f, env });
    const u = new URL(url);
    expect(u.origin + u.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const p = u.searchParams;
    // Drive signs in with its own client (config.ts).
    expect(p.get("client_id")).toBe(env.RIG_GOOGLE_DRIVE_CLIENT_ID);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("access_type")).toBe("offline");
    expect(p.get("prompt")).toBe("consent");
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get("state")?.length).toBeGreaterThan(20);
    expect(p.get("scope")?.split(" ").sort()).toEqual(
      [
        "openid",
        "email",
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/drive.file",
      ].sort(),
    );
    const redirect = p.get("redirect_uri") ?? "";
    expect(redirect).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(JSON.stringify(p.toString())).not.toContain("drive-secret");

    // A redirect with someone else's state is turned away, and the sign-in keeps waiting.
    const wrong = await fetch(`${redirect}?code=evil&state=nope`);
    expect(wrong.status).toBe(400);
    expect(await wrong.text()).toContain("out of date");
    expect(seen).toHaveLength(0);

    const ok = await fetch(`${redirect}?code=the-code&state=${p.get("state")}`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Signed in. You can close this tab and go back to Rig.");

    expect(seen).toHaveLength(1);
    const form = new URLSearchParams(String(seen[0]?.init.body));
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("the-code");
    expect(form.get("redirect_uri")).toBe(redirect);
    expect(form.get("client_secret")).toBe("drive-secret");
    const verifier = form.get("code_verifier") ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(p.get("code_challenge"));

    expect(doneCalls).toBe(1);
    const entry = appsState().apps.find((a) => a.id === "google-drive");
    expect(entry).toMatchObject({ added: true, connected: true, account: "ana@example.com" });
    expect(JSON.stringify(appsState())).not.toContain("refresh-new");
    const creds = readApps().creds["google-drive"];
    expect(creds).toMatchObject({
      refreshToken: "refresh-new",
      accessToken: "access-new",
      email: "ana@example.com",
      client: "drive",
    });
    expect(Number(creds?.expiresAt)).toBeGreaterThan(Date.now() + 3_500_000);

    // The loopback server is gone once it's done.
    await expect(fetch(`${redirect}?code=again&state=${p.get("state")}`)).rejects.toThrow();
  });

  it("a new sign-in replaces the pending one", async () => {
    const { f } = fakeFetch(() => [404, {}]);
    const first = new URL((await signInApp("google-calendar", () => {}, { fetch: f, env })).url);
    const second = new URL((await signInApp("google-calendar", () => {}, { fetch: f, env })).url);
    expect(first.searchParams.get("scope")).toContain("calendar.events");
    expect(first.searchParams.get("client_id")).toBe(env.RIG_GOOGLE_CLIENT_ID);
    const old = first.searchParams.get("redirect_uri") ?? "";
    await expect(fetch(`${old}?code=x&state=${first.searchParams.get("state")}`)).rejects.toThrow();
    expect(second.searchParams.get("state")).not.toBe(first.searchParams.get("state"));
  });

  it("refreshes an access token that's about to run out, and saves it", async () => {
    signedIn("google-drive", Date.now() + 10_000);
    const { f, seen } = fakeFetch((url) =>
      url === "https://oauth.test/token"
        ? [200, { access_token: "access-2", expires_in: 3600 }]
        : [200, { files: [] }],
    );
    await appView("google-drive", "recent", {}, { fetch: f, env });
    const form = new URLSearchParams(String(seen[0]?.init.body));
    expect(form.get("grant_type")).toBe("refresh_token");
    expect(form.get("refresh_token")).toBe("refresh-1");
    expect(form.get("client_id")).toBe(env.RIG_GOOGLE_DRIVE_CLIENT_ID);
    expect(auth(seen[1])).toBe("Bearer access-2");
    expect(readApps().creds["google-drive"]).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-1",
      email: "me@example.com",
    });
  });

  it("asks to sign in again when Google revoked the sign-in", async () => {
    signedIn("google-drive", 0);
    const { f } = fakeFetch(() => [400, { error: "invalid_grant" }]);
    await expect(appView("google-drive", "recent", {}, { fetch: f, env })).rejects.toThrow(
      /Sign in with Google again in Apps/,
    );
  });
});

describe("Google Drive", () => {
  const doc = {
    id: "doc1",
    name: "Design notes",
    mimeType: "application/vnd.google-apps.document",
    modifiedTime: new Date(Date.now() - 2 * 3_600_000).toISOString(),
    webViewLink: "https://docs.google.com/document/d/doc1/edit",
    ownedByMe: true,
  };
  const sheet = {
    id: "sheet1",
    name: "Budget",
    mimeType: "application/vnd.google-apps.spreadsheet",
    owners: [{ displayName: "Li", me: false }],
  };

  it("lists recent files with their type, owner and age", async () => {
    signedIn("google-drive");
    const { f, seen } = fakeFetch(() => [200, { files: [doc, sheet] }]);
    const r = await appView("google-drive", "recent", {}, { fetch: f, env });
    const u = new URL(seen[0]?.url ?? "");
    expect(u.origin + u.pathname).toBe("https://google.test/drive/v3/files");
    expect(u.searchParams.get("orderBy")).toBe("modifiedTime desc");
    expect(u.searchParams.get("q")).toBe("trashed = false");
    expect(auth(seen[0])).toBe("Bearer access-1");
    expect(r.items[0]).toMatchObject({
      id: "doc1",
      title: "Design notes",
      subtitle: "Doc",
      meta: ["Owner: you", "Edited 2h ago"],
      url: doc.webViewLink,
      context: true,
    });
    expect(r.items[1]).toMatchObject({ subtitle: "Sheet", meta: ["Owner: Li"] });
  });

  it("searches names and text, with quotes escaped", async () => {
    signedIn("google-drive");
    const { f, seen } = fakeFetch(() => [200, { files: [] }]);
    const r = await appView("google-drive", "search", { query: "bob's" }, { fetch: f, env });
    expect(new URL(seen[0]?.url ?? "").searchParams.get("q")).toBe(
      "(name contains 'bob\\'s' or fullText contains 'bob\\'s') and trashed = false",
    );
    expect(r.note).toBeTruthy();
    const shared = fakeFetch(() => [200, { files: [] }]);
    await appView("google-drive", "shared", {}, { fetch: shared.f, env });
    expect(new URL(shared.seen[0]?.url ?? "").searchParams.get("q")).toBe(
      "sharedWithMe = true and trashed = false",
    );
  });

  it("hands a Doc to the agent as exported text", async () => {
    signedIn("google-drive");
    const { f, seen } = fakeFetch((url) =>
      url.includes("/export?")
        ? url.includes("text%2Fmarkdown")
          ? [400, { error: { message: "nope" } }]
          : [200, "Hello from the doc.\nSecond line."]
        : [200, doc],
    );
    const { text } = await appContext("google-drive", "doc1", { fetch: f, env });
    expect(text).toContain("Google Drive Doc: Design notes");
    expect(text).toContain(doc.webViewLink);
    expect(text).toContain("Hello from the doc.\nSecond line.");
    expect(seen.map((s) => s.url)).toContain(
      "https://google.test/drive/v3/files/doc1/export?mimeType=text%2Fplain",
    );
    for (const s of seen) expect(auth(s)).toBe("Bearer access-1");
  });

  it("cuts long files off with a note", async () => {
    signedIn("google-drive");
    const { f } = fakeFetch((url) =>
      url.includes("alt=media")
        ? [200, "x".repeat(50_000)]
        : [200, { id: "t", name: "log.txt", mimeType: "text/plain", size: "50000" }],
    );
    const { text } = await appContext("google-drive", "t", { fetch: f, env });
    expect(text).toContain("Cut off after 40,000 characters");
    expect(text.length).toBeLessThan(41_000);
  });

  it("creates a Google Doc from text and opens it", async () => {
    signedIn("google-drive");
    const { f, seen } = fakeFetch(() => [
      200,
      { id: "new1", name: "Plan", webViewLink: "https://docs.google.com/document/d/new1/edit" },
    ]);
    const r = await appAction(
      "google-drive",
      "new-doc",
      undefined,
      { title: "Plan", content: "Step one." },
      { fetch: f, env },
    );
    expect(r).toMatchObject({ url: "https://docs.google.com/document/d/new1/edit" });
    const u = new URL(seen[0]?.url ?? "");
    expect(u.origin + u.pathname).toBe("https://google.test/upload/drive/v3/files");
    expect(u.searchParams.get("uploadType")).toBe("multipart");
    expect(seen[0]?.init.method).toBe("POST");
    const type = new Headers(seen[0]?.init.headers).get("content-type") ?? "";
    const boundary = type.match(/^multipart\/related; boundary=(.+)$/)?.[1];
    expect(boundary).toBeTruthy();
    const body = String(seen[0]?.init.body);
    expect(body).toContain(`--${boundary}\r\nContent-Type: application/json`);
    expect(body).toContain('{"name":"Plan","mimeType":"application/vnd.google-apps.document"}');
    expect(body).toContain("Content-Type: text/plain; charset=UTF-8\r\n\r\nStep one.\r\n");
    expect(body.endsWith(`--${boundary}--\r\n`)).toBe(true);
  });
});

describe("Google Calendar", () => {
  const now = Date.now();
  const meeting = {
    id: "ev1",
    summary: "Design review",
    htmlLink: "https://calendar.google.com/event?eid=ev1",
    hangoutLink: "https://meet.google.com/abc-defg-hij",
    location: "Room 4",
    description: "<p>Agenda:</p><ul><li>Specs &amp; mocks</li></ul>",
    start: { dateTime: new Date(now - 10 * 60_000).toISOString() },
    end: { dateTime: new Date(now + 20 * 60_000).toISOString() },
    organizer: { email: "li@example.com", displayName: "Li" },
    attendees: [
      { email: "li@example.com", displayName: "Li", organizer: true, responseStatus: "accepted" },
      { email: "me@example.com", self: true, responseStatus: "needsAction" },
    ],
  };
  const lunch = {
    id: "ev2",
    summary: "Focus",
    start: { date: "2027-01-02" },
    end: { date: "2027-01-03" },
    organizer: { email: "me@example.com", self: true },
  };

  it("lists today's events with times, call link, guests and your reply", async () => {
    signedIn("google-calendar");
    const { f, seen } = fakeFetch(() => [200, { items: [meeting, lunch] }]);
    const r = await appView("google-calendar", "today", {}, { fetch: f, env });
    const u = new URL(seen[0]?.url ?? "");
    expect(u.origin + u.pathname).toBe("https://google.test/calendar/v3/calendars/primary/events");
    expect(u.searchParams.get("singleEvents")).toBe("true");
    expect(u.searchParams.get("orderBy")).toBe("startTime");
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    expect(u.searchParams.get("timeMin")).toBe(today.toISOString());
    const s = new Date(meeting.start.dateTime);
    const e = new Date(meeting.end.dateTime);
    expect(r.items[0]).toMatchObject({
      id: "ev1",
      title: "Design review",
      meta: ["meet.google.com/abc-defg-hij", "Room 4", "2 guests", "Not answered"],
      url: meeting.htmlLink,
      badge: { text: "Now" },
      context: true,
    });
    expect(r.items[0]?.subtitle).toContain(`${clock(s)}–`);
    expect(r.items[0]?.subtitle).toContain(clock(e));
    expect(r.items[0]?.actions?.map((a) => a.id)).toEqual(["accept", "decline"]);
    expect(r.items[1]).toMatchObject({ title: "Focus", subtitle: "All day" });
    expect(r.items[1]?.actions?.map((a) => a.id)).toEqual(["delete"]);
  });

  it("writes the event out for the agent", async () => {
    signedIn("google-calendar");
    const { f } = fakeFetch(() => [200, meeting]);
    const { text } = await appContext("google-calendar", "ev1", { fetch: f, env });
    expect(text).toContain("Calendar event: Design review");
    expect(text).toContain("Where: Room 4");
    expect(text).toContain("Video call: https://meet.google.com/abc-defg-hij");
    expect(text).toContain("Organizer: Li <li@example.com>");
    expect(text).toContain("- me@example.com (you): Not answered");
    expect(text).toContain("- Specs & mocks");
    expect(text).not.toContain("<p>");
  });

  it("creates an event with guests and a Meet link", async () => {
    signedIn("google-calendar");
    const { f, seen } = fakeFetch((_url, init) => [
      200,
      { id: "new", ...JSON.parse(String(init.body)), htmlLink: "https://calendar.google.com/x" },
    ]);
    const r = await appAction(
      "google-calendar",
      "new-event",
      undefined,
      {
        title: "Kickoff",
        start: "2027-01-05T10:00",
        duration: "45",
        attendees: "ana@example.com, li@example.com",
        description: "Bring ideas",
        meet: "yes",
      },
      { fetch: f, env },
    );
    const u = new URL(seen[0]?.url ?? "");
    expect(seen[0]?.init.method).toBe("POST");
    expect(u.searchParams.get("conferenceDataVersion")).toBe("1");
    expect(u.searchParams.get("sendUpdates")).toBe("all");
    const body = bodyOf(seen[0]);
    expect(body.summary).toBe("Kickoff");
    expect(body.description).toBe("Bring ideas");
    expect(body.start.dateTime).toBe(new Date(2027, 0, 5, 10, 0).toISOString());
    expect(body.end.dateTime).toBe(new Date(2027, 0, 5, 10, 45).toISOString());
    expect(body.attendees).toEqual([{ email: "ana@example.com" }, { email: "li@example.com" }]);
    expect(body.conferenceData.createRequest.conferenceSolutionKey).toEqual({
      type: "hangoutsMeet",
    });
    expect(body.conferenceData.createRequest.requestId).toBeTruthy();
    expect(r.message).toContain("Kickoff");
    expect(r.item?.title).toBe("Kickoff");
  });

  it("creates a plain event without Meet or guests, and checks emails", async () => {
    signedIn("google-calendar");
    const { f, seen } = fakeFetch((_url, init) => [
      200,
      { id: "n", ...JSON.parse(String(init.body)) },
    ]);
    await appAction(
      "google-calendar",
      "new-event",
      undefined,
      { title: "Solo", start: "2027-01-05T09:00", meet: "no" },
      { fetch: f, env },
    );
    const u = new URL(seen[0]?.url ?? "");
    expect(u.searchParams.get("conferenceDataVersion")).toBeNull();
    expect(u.searchParams.get("sendUpdates")).toBe("none");
    const body = bodyOf(seen[0]);
    expect(body.conferenceData).toBeUndefined();
    expect(body.attendees).toBeUndefined();
    expect(new Date(body.end.dateTime).getTime() - new Date(body.start.dateTime).getTime()).toBe(
      30 * 60_000,
    );
    await expect(
      appAction(
        "google-calendar",
        "new-event",
        undefined,
        { title: "x", start: "2027-01-05T09:00", attendees: "not-an-email" },
        { fetch: f, env },
      ),
    ).rejects.toThrow(/isn't an email address/);
  });

  it("accepts an invite by patching your own reply", async () => {
    signedIn("google-calendar");
    const { f, seen } = fakeFetch((_url, init) =>
      init.method === "PATCH"
        ? [200, { ...meeting, attendees: JSON.parse(String(init.body)).attendees }]
        : [200, meeting],
    );
    const r = await appAction("google-calendar", "accept", "ev1", {}, { fetch: f, env });
    const patch = seen.find((s) => s.init.method === "PATCH");
    expect(patch?.url).toBe(
      "https://google.test/calendar/v3/calendars/primary/events/ev1?sendUpdates=all",
    );
    expect(bodyOf(patch).attendees).toEqual([
      meeting.attendees[0],
      { email: "me@example.com", self: true, responseStatus: "accepted" },
    ]);
    expect(r.message).toBe("Accepted");
    expect(r.item?.actions?.map((a) => a.id)).toEqual(["decline"]);
  });

  it("only deletes events you organize", async () => {
    signedIn("google-calendar");
    const { f } = fakeFetch(() => [200, meeting]);
    await expect(
      appAction("google-calendar", "delete", "ev1", {}, { fetch: f, env }),
    ).rejects.toThrow(/Only the organizer/);
    const own = fakeFetch((_url, init) => (init.method === "DELETE" ? [204, null] : [200, lunch]));
    const r = await appAction("google-calendar", "delete", "ev2", {}, { fetch: own.f, env });
    expect(r).toEqual({ message: "Deleted", removed: true });
    expect(own.seen[1]?.init.method).toBe("DELETE");
  });
});
