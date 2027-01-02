/**
 * Google sign-in for the Google apps (Drive, Calendar): OAuth 2.0 for installed apps, with a
 * loopback redirect to a short-lived server on 127.0.0.1 and PKCE. Tokens only ever go to Google.
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { GOOGLE_DRIVE_OAUTH_CLIENT, GOOGLE_OAUTH_CLIENT } from "../config.js";
import { type AppCtx, AppError, type Creds } from "./types.js";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** Refresh this long before the access token runs out, so a request never starts with a dead one. */
const REFRESH_MARGIN_MS = 60_000;

/** The token endpoint. RIG_GOOGLE_OAUTH: tests. */
function oauthBase(ctx: AppCtx) {
  return (ctx.env.RIG_GOOGLE_OAUTH ?? "https://oauth2.googleapis.com").replace(/\/+$/, "");
}

/** Google's APIs. RIG_GOOGLE_API: tests. */
export function googleApi(ctx: AppCtx) {
  return (ctx.env.RIG_GOOGLE_API ?? "https://www.googleapis.com").replace(/\/+$/, "");
}

/**
 * Which OAuth client an app signs in with: Drive has its own (see config.ts). The env wins so
 * tests (and development copies) don't have to change globals.
 */
function client(ctx: AppCtx, kind: string | undefined) {
  if (kind === "drive")
    return {
      id: ctx.env.RIG_GOOGLE_DRIVE_CLIENT_ID ?? GOOGLE_DRIVE_OAUTH_CLIENT.id,
      secret: ctx.env.RIG_GOOGLE_DRIVE_CLIENT_SECRET ?? GOOGLE_DRIVE_OAUTH_CLIENT.secret,
    };
  return {
    id: ctx.env.RIG_GOOGLE_CLIENT_ID ?? GOOGLE_OAUTH_CLIENT.id,
    secret: ctx.env.RIG_GOOGLE_CLIENT_SECRET ?? GOOGLE_OAUTH_CLIENT.secret,
  };
}
const clientKind = (appId: string) => (appId === "google-drive" ? "drive" : "default");

type TokenResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
};

/** A form POST to Google's token endpoint. Never puts a token in the error it throws. */
async function tokenRequest(ctx: AppCtx, form: Record<string, string>): Promise<TokenResponse> {
  let res: Response;
  try {
    res = await ctx.fetch(`${oauthBase(ctx)}/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new AppError("Couldn't reach Google. Check your internet connection and try again.");
  }
  let body: TokenResponse = {};
  try {
    body = (await res.json()) as TokenResponse;
  } catch {}
  if (!res.ok || body.error) {
    const e = new AppError(`Google refused the sign-in (${body.error ?? res.status}).`);
    (e as AppError & { code?: string }).code = body.error;
    throw e;
  }
  return body;
}

/** The email in Google's id_token. It came straight from Google over TLS, so it isn't re-checked. */
function emailFromIdToken(idToken: string | undefined): string | null {
  const payload = idToken?.split(".")[1];
  if (!payload) return null;
  try {
    const o = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { email?: unknown };
    return typeof o.email === "string" ? o.email : null;
  } catch {
    return null;
  }
}

async function emailFromUserinfo(ctx: AppCtx, accessToken: string): Promise<string | null> {
  try {
    const res = await ctx.fetch(`${googleApi(ctx)}/oauth2/v3/userinfo`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const o = (await res.json()) as { email?: unknown };
    return typeof o.email === "string" ? o.email : null;
  } catch {
    return null;
  }
}

const page = (title: string, text: string) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title>` +
  `<body style="font:16px system-ui,sans-serif;margin:4rem auto;max-width:32rem;padding:0 1rem">` +
  `<h1 style="font-size:1.25rem">${title}</h1><p>${text}</p></body>`;

const OK_PAGE = page("Signed in", "Signed in. You can close this tab and go back to Rig.");
const errorPage = (text: string) => page("Sign-in didn't work", text);

/** The pending sign-in of each app: a new one replaces the old. */
const pending = new Map<string, () => void>();

/** Stops a pending sign-in and closes its server (tests, and a new sign-in replacing it). */
export function cancelGoogleSignIn(appId: string): void {
  pending.get(appId)?.();
}

/**
 * Starts a Google sign-in: listens on 127.0.0.1 for Google's redirect and returns the page to
 * open. When the browser comes back, trades the code for tokens and calls `done`.
 */
export async function googleSignIn(
  ctx: AppCtx,
  appId: string,
  scopes: string[],
  done: (creds: Creds, account: string | null) => void,
): Promise<{ url: string }> {
  const kind = clientKind(appId);
  const c = client(ctx, kind);
  if (!c.id) throw new AppError("Google sign-in isn't set up in this copy of Rig yet.");
  cancelGoogleSignIn(appId);

  const state = randomBytes(24).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  let finished = false;
  // Set while the code is traded, so a second redirect can't start another trade.
  let trading = false;
  let timer: NodeJS.Timeout | undefined;
  const server: Server = createServer();
  const stop = () => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    if (pending.get(appId) === stop) pending.delete(appId);
    server.close();
    server.closeAllConnections();
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const redirectUri = `http://127.0.0.1:${port}/`;

  server.on("request", (req, res) => {
    const answer = (status: number, html: string) => {
      res.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(html);
    };
    const q = new URL(req.url ?? "/", redirectUri).searchParams;
    if (finished || trading || (!q.has("code") && !q.has("error")))
      return answer(404, errorPage("Not found."));
    // Only the browser that started this sign-in knows the state; anything else is refused.
    if (q.get("state") !== state)
      return answer(400, errorPage("This sign-in link is out of date. Start again in Rig."));
    const error = q.get("error");
    const code = q.get("code");
    if (error || !code) {
      answer(
        400,
        errorPage(
          error === "access_denied"
            ? "You didn't allow access. Start again in Rig if you change your mind."
            : "Google didn't finish the sign-in. Start again in Rig.",
        ),
      );
      return stop();
    }
    trading = true;
    void (async () => {
      try {
        const t = await tokenRequest(ctx, {
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
          client_id: c.id,
          client_secret: c.secret,
        });
        if (!t.access_token || !t.refresh_token)
          throw new AppError("Google didn't send a sign-in Rig can keep.");
        const email =
          emailFromIdToken(t.id_token) ?? (await emailFromUserinfo(ctx, t.access_token));
        const creds: Creds = {
          refreshToken: t.refresh_token,
          accessToken: t.access_token,
          expiresAt: String(Date.now() + (t.expires_in ?? 3600) * 1000),
          // A refresh has to use the client that signed in.
          client: kind,
        };
        if (email) creds.email = email;
        done(creds, email);
        answer(200, OK_PAGE);
      } catch (e) {
        answer(
          500,
          errorPage(
            e instanceof AppError
              ? `${e.message} Start again in Rig.`
              : "Rig couldn't finish it. Start again.",
          ),
        );
      } finally {
        stop();
      }
    })();
  });

  timer = setTimeout(stop, SIGN_IN_TIMEOUT_MS);
  timer.unref();
  pending.set(appId, stop);

  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: c.id,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: ["openid", "email", ...scopes].join(" "),
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: "true",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  return { url: url.toString() };
}

/** Refreshes in flight, by refresh token, so parallel requests share one. */
const refreshing = new Map<string, Promise<string>>();

/** A valid access token, refreshed (and saved) when it's about to run out. */
export async function googleToken(ctx: AppCtx): Promise<string> {
  const { accessToken, refreshToken, expiresAt } = ctx.creds;
  if (accessToken && Number(expiresAt) - REFRESH_MARGIN_MS > Date.now()) return accessToken;
  if (!refreshToken) throw new AppError("Sign in with Google again in Apps.");
  const inFlight = refreshing.get(refreshToken);
  if (inFlight) return inFlight;
  const run = (async () => {
    const c = client(ctx, ctx.creds.client);
    let t: TokenResponse;
    try {
      t = await tokenRequest(ctx, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: c.id,
        client_secret: c.secret,
      });
    } catch (e) {
      if ((e as { code?: string }).code === "invalid_grant")
        throw new AppError(
          "Google ended Rig's sign-in (it was revoked or expired). Sign in with Google again in Apps.",
        );
      throw e;
    }
    if (!t.access_token) throw new AppError("Google didn't send a new sign-in. Try again.");
    const next: Creds = {
      ...ctx.creds,
      accessToken: t.access_token,
      expiresAt: String(Date.now() + (t.expires_in ?? 3600) * 1000),
    };
    // Google may rotate the refresh token; keep the new one when it does.
    if (t.refresh_token) next.refreshToken = t.refresh_token;
    ctx.save(next);
    ctx.creds = next;
    return t.access_token;
  })();
  refreshing.set(refreshToken, run);
  try {
    return await run;
  } finally {
    refreshing.delete(refreshToken);
  }
}

/** Headers for a Google API call with a fresh access token. */
export async function googleAuth(ctx: AppCtx): Promise<Record<string, string>> {
  return { authorization: `Bearer ${await googleToken(ctx)}` };
}

/**
 * A text download from a Google API (Drive exports and file contents), with the same kind of
 * errors as appJson. Stops reading after `max` characters.
 */
export async function googleText(
  ctx: AppCtx,
  app: string,
  url: string,
  max: number,
): Promise<{ text: string; cut: boolean }> {
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      headers: await googleAuth(ctx),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    if (e instanceof AppError) throw e;
    throw new AppError(`Couldn't reach ${app}. Check your internet connection and try again.`);
  }
  if (res.status === 401 || res.status === 403) {
    await res.body?.cancel();
    throw new AppError(`${app} refused (${res.status}). Sign in with Google again in Apps.`);
  }
  if (res.status === 404) {
    await res.body?.cancel();
    throw new AppError(`${app} couldn't find that. It may have been deleted.`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new AppError(`${app} answered ${res.status}.`);
  }
  let text = "";
  let cut = false;
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  if (reader) {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length > max) {
        cut = true;
        await reader.cancel();
        break;
      }
    }
    if (!cut) text += decoder.decode();
  }
  if (text.length > max) {
    text = text.slice(0, max);
    cut = true;
  }
  return { text, cut };
}
