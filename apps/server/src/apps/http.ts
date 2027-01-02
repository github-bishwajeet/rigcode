import { type AppCtx, AppError } from "./types.js";

const TIMEOUT_MS = 20_000;

/**
 * JSON over HTTPS to an app's API, with a timeout and errors the user can act on. The token only
 * goes to the app it belongs to: callers pass that app's own URL and headers.
 */
export async function appJson<T>(
  ctx: AppCtx,
  app: string,
  url: string,
  init: RequestInit & { json?: unknown } = {},
): Promise<T> {
  const { json, ...rest } = init;
  const headers = new Headers(rest.headers);
  if (json !== undefined) headers.set("content-type", "application/json");
  headers.set("accept", "application/json");
  let res: Response;
  try {
    res = await ctx.fetch(url, {
      ...rest,
      headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new AppError(`Couldn't reach ${app}. Check your internet connection and try again.`);
  }
  const text = await res.text();
  if (res.status === 401 || res.status === 403)
    throw new AppError(
      `${app} refused the sign-in (${res.status}). Reconnect ${app} in Apps, or check the token's permissions.`,
    );
  if (res.status === 404)
    throw new AppError(`${app} couldn't find that. It may have been deleted.`);
  if (res.status === 429)
    throw new AppError(`${app} says too many requests. Try again in a minute.`);
  if (!res.ok) throw new AppError(`${app} answered ${res.status}: ${shortError(text)}`);
  if (!text) return undefined as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new AppError(`${app} sent something Rig couldn't read.`);
  }
}

/** The useful part of an error body, never more than a line. */
function shortError(text: string): string {
  try {
    const o = JSON.parse(text) as Record<string, unknown>;
    const m =
      o.detail ?? o.message ?? o.error ?? o.err ?? (o.error as { message?: string })?.message;
    if (typeof m === "string") return m.slice(0, 200);
    if (m && typeof m === "object" && typeof (m as { message?: unknown }).message === "string")
      return String((m as { message: string }).message).slice(0, 200);
  } catch {}
  return text.replace(/\s+/g, " ").slice(0, 200) || "no details";
}

/** "3h ago" style, for list meta. */
export function ago(iso: string | number | undefined | null, now = Date.now()): string | undefined {
  if (!iso) return undefined;
  const t = typeof iso === "number" ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) return undefined;
  const s = Math.max(0, Math.round((now - t) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(t).toISOString().slice(0, 10);
}

export function need(input: Record<string, string>, key: string, label: string): string {
  const v = input[key]?.trim();
  if (!v) throw new AppError(`${label} is required.`);
  return v;
}
