import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { getConnInfo } from "@hono/node-server/conninfo";
import { serveStatic } from "@hono/node-server/serve-static";
import { createNodeWebSocket } from "@hono/node-ws";
import {
  ClientMessage,
  type ProviderStatus,
  type ServerInfo,
  type ServerMessage,
} from "@rigcode/contracts";
import type { Context } from "hono";
import { Hono } from "hono";
import type { WSContext } from "hono/ws";
import { loadAccount } from "./account.js";
import { clerkJwtMatchesLinkedAccount } from "./clerk-auth.js";
import { APP_ID, dataDir, VERSION } from "./config.js";
import { attachmentFile, resolveLocalMedia } from "./files.js";
import { githubRemote } from "./github.js";
import { AGENT_KEY, githubApp } from "./github-app.js";
import { type Orchestrator, UserError } from "./orchestrator.js";
import { loadPairing } from "./pairing.js";
import type { Store } from "./store.js";

const WEB_DIST =
  process.env.RIG_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

/** The port Rig's own page is served from; set once the server is listening. */
let ownPort = 0;
export function setOwnPort(port: number) {
  ownPort = port;
}
/** The Vite dev server (`bun dev`), when Rig isn't serving its own page. */
const DEV_PORTS = process.env.RIG_SERVE_WEB === "1" ? [] : [5173];

/**
 * Only Rig's own page may connect: a loopback origin on Rig's port (or the dev server's). Any
 * other origin, including other local ports (an untrusted repo's dev server), is refused.
 */
export function isAllowedOrigin(origin: string | undefined, port = ownPort): boolean {
  if (!origin) return true; // non-browser clients (CLI, tests, React Native); see fromAnotherSite
  try {
    const u = new URL(origin);
    const p = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    const loopback =
      u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    return loopback && u.protocol === "http:" && (p === port || DEV_PORTS.includes(p) || !port);
  } catch {
    return false;
  }
}

/**
 * Browsers send no Origin on plain GETs (a link, an <img>, window.open), but they do say where the
 * request came from. Anything a page on another site (or another local port) set off is refused,
 * so a web page can't load Rig's routes or files from 127.0.0.1.
 */
function fromAnotherSite(c: Context): boolean {
  const site = c.req.header("sec-fetch-site");
  return !!site && site !== "same-origin" && site !== "none";
}

/**
 * Files and images Rig serves (attachments, local previews) are shown, never run: no scripts, no
 * same-origin access, so a crafted SVG or HTML file can't use Rig's origin to reach /ws.
 */
const MEDIA_HEADERS = {
  "content-security-policy":
    "sandbox; default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; font-src data:",
  "x-content-type-options": "nosniff",
};

function requestHost(c: Context): string {
  return (c.req.header("host") ?? "").split(":")[0] ?? "";
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

/** Where the connection really comes from. The Host header is the client's to choose. */
function remoteAddress(c: Context): string {
  try {
    return getConnInfo(c).remote.address ?? "";
  } catch {
    return ""; // not a node socket (tests calling app.request): treated as remote
  }
}

export function isLoopbackAddress(address: string): boolean {
  return (
    address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1" ||
    /^(::ffff:)?127\.\d+\.\d+\.\d+$/.test(address)
  );
}

/**
 * Failed sign-ins per address. After {@link MAX_FAILURES} in {@link FAILURE_WINDOW_MS}, that
 * address is refused for the rest of the window, so the pairing code can't be guessed on the LAN.
 */
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 5 * 60_000;
const failures = new Map<string, { count: number; since: number }>();

export function isLockedOut(address: string, now = Date.now()): boolean {
  const f = failures.get(address);
  if (!f) return false;
  if (now - f.since > FAILURE_WINDOW_MS) {
    failures.delete(address);
    return false;
  }
  return f.count >= MAX_FAILURES;
}

export function recordFailure(address: string, now = Date.now()) {
  const f = failures.get(address);
  if (!f || now - f.since > FAILURE_WINDOW_MS) failures.set(address, { count: 1, since: now });
  else f.count++;
  if (failures.size > 10_000) failures.clear(); // bounded; a flood only resets the counts
}

/** Compares secrets in constant time, so response timing doesn't leak how much matched. */
export function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y) && a.length === b.length;
}

/**
 * This machine's own desktop/web app (a loopback connection, to a loopback host, from an allowed
 * origin) needs no token. Everything else, including LAN requests that claim a loopback Host,
 * must present the pairing token or a Clerk JWT for the linked account.
 */
export async function authorizeClient(c: Context): Promise<Response | null> {
  const address = remoteAddress(c);
  const origin = c.req.header("origin");
  if (isLoopbackAddress(address) && isLoopbackHost(requestHost(c))) {
    if (!isAllowedOrigin(origin)) return c.text("Forbidden origin", 403);
    if (!origin && fromAnotherSite(c)) return c.text("Forbidden", 403);
    return null;
  }
  const pairing = loadPairing();
  if (!pairing.enabled) return c.text("Mobile pairing is off", 403);
  if (isLockedOut(address)) return c.text("Too many attempts. Try again in a few minutes.", 429);
  const token =
    c.req.query("token") ??
    c.req.query("clerkJwt") ??
    c.req.header("x-rig-token") ??
    c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ??
    "";
  if (token && sameSecret(token, pairing.token)) return null;
  // Only something shaped like a JWT is worth verifying.
  if (token.split(".").length === 3 && (await clerkJwtMatchesLinkedAccount(token))) return null;
  recordFailure(address);
  return c.text("Unauthorized", 401);
}

/** A simple per-minute allowance, so a runaway or hijacked agent can't pull tokens in a loop. */
export class Budget {
  private used: number[] = [];
  constructor(
    private max: number,
    private windowMs = 60_000,
  ) {}
  take(now = Date.now()): boolean {
    this.used = this.used.filter((t) => now - t < this.windowMs);
    if (this.used.length >= this.max) return false;
    this.used.push(now);
    return true;
  }
}

const tokenBudget = new Budget(30);

/** Whether `cwd` is inside one of Rig's projects or its worktrees folder. */
export function isRigFolder(cwd: string, projects: { path: string }[]): boolean {
  const at = resolve(cwd);
  const within = (dir: string) => {
    const d = resolve(dir);
    return at === d || at.startsWith(d.endsWith(sep) ? d : d + sep);
  };
  return projects.some((p) => within(p.path)) || within(join(dataDir(), "worktrees"));
}

export function createHttpApp(opts: {
  store: Store;
  getOrchestrator: () => Orchestrator;
  info: ServerInfo;
  serveWeb: boolean;
  getProviders?: () => ProviderStatus[];
  /** Connected apps (here and through the relay), for the cloud computer's idle stop. */
  onClients?: (n: number) => void;
}) {
  const app = new Hono();
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const clients = new Set<{ send(data: string): void }>();

  /**
   * One connected app: gets the snapshot, then its commands are answered. Used for WebSockets
   * here and for phones coming in through the relay (relay-host.ts).
   */
  const attachClient = (peer: { send(data: string): void }, local = false) => {
    clients.add(peer);
    opts.onClients?.(clients.size);
    const snapshot: ServerMessage = {
      type: "snapshot",
      projects: opts.store.listProjects(),
      threads: opts.store.listThreads(),
      providers: opts.getProviders?.() ?? [],
      server: opts.info,
    };
    peer.send(JSON.stringify(snapshot));
    return {
      async message(data: string) {
        let id = "unknown";
        try {
          const raw: unknown = JSON.parse(data);
          // Answer with the request's id even when the command is invalid, so the caller isn't left waiting.
          const rawId = (raw as { id?: unknown } | null)?.id;
          if (typeof rawId === "string") id = rawId;
          const parsed = ClientMessage.safeParse(raw);
          if (!parsed.success) {
            const issue = parsed.error.issues[0];
            throw new UserError(
              `Invalid command${issue?.path.length ? ` (${issue.path.join(".")})` : ""}: ${issue?.message}`,
            );
          }
          id = parsed.data.id;
          const result = await opts.getOrchestrator().handle(parsed.data.command, { local });
          peer.send(JSON.stringify({ type: "ack", id, ok: true, result } satisfies ServerMessage));
        } catch (err) {
          if (!(err instanceof UserError)) console.error("[rig] command failed:", err);
          const error = err instanceof Error ? err.message : String(err);
          const code = err instanceof UserError ? err.code : undefined;
          peer.send(
            JSON.stringify({ type: "ack", id, ok: false, error, code } satisfies ServerMessage),
          );
        }
      },
      close() {
        clients.delete(peer);
        opts.onClients?.(clients.size);
      },
    };
  };
  const sessions = new WeakMap<WSContext, ReturnType<typeof attachClient>>();

  const broadcast = (msg: ServerMessage) => {
    const data = JSON.stringify(msg);
    for (const ws of clients) ws.send(data);
  };

  app.get("/__rig/health", (c) =>
    c.json({
      app: APP_ID,
      pid: process.pid,
      version: opts.info.version,
      pairingEnabled: opts.info.pairingEnabled ?? false,
    }),
  );
  /** Unauthenticated LAN probe for same-account mobile discovery. */
  app.get("/__rig/discover", (c) => {
    const account = loadAccount();
    const pairing = loadPairing();
    return c.json({
      app: APP_ID,
      version: VERSION,
      port: opts.info.port ?? (Number((c.req.header("host") ?? "").split(":")[1]) || 4580),
      name: hostname(),
      // Phones match this to their own account. The email isn't sent: anyone on the Wi-Fi can ask.
      accountUserId: account?.userId ?? null,
      accountEmail: null,
      pairingEnabled: pairing.enabled,
    });
  });
  /**
   * `rig-gh` (run by agents on this computer) asks for a rig-code[bot] token for the repo it's
   * in. Only callers that know the per-launch key Rig gives its agents get an answer.
   */
  app.post("/__rig/github-app/token", async (c) => {
    // Only agents on this computer, with this launch's key, a few times a minute.
    const from = remoteAddress(c);
    if (!isLoopbackAddress(from)) return c.text("", 403);
    if (!sameSecret(c.req.header("x-rig-agent-key") ?? "", AGENT_KEY)) return c.text("", 403);
    if (!tokenBudget.take()) return c.text("", 429);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const named = String(form.repo ?? "")
      .trim()
      .toLowerCase();
    const cwd = String(form.cwd ?? "");
    // Only the repo the agent is working in: `-R other/repo` runs as the user instead.
    const here = cwd
      ? await githubRemote(cwd)
          .then((r) => (r ? `${r.repo.owner}/${r.repo.repo}` : null))
          .catch(() => null)
      : null;
    // …and only in a folder Rig works in: a project or one of its worktrees.
    const known = cwd !== "" && isRigFolder(cwd, opts.store.listProjects());
    const repo = known && here && (!named || named === here.toLowerCase()) ? here : null;
    const token = repo ? await githubApp.botToken(repo).catch(() => null) : null;
    console.log(
      `[rig-gh] ${token ? "bot token" : "no token"} for ${repo ?? (named || "?")} (${cwd || "no folder"})`,
    );
    return token ? c.text(token, 200, { "cache-control": "no-store" }) : c.text("", 404);
  });
  app.get("/__rig/server", async (c) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    return c.json({ wsUrl: `ws://${c.req.header("host")}/ws` });
  });

  // Images sent in messages. Ids are random, and only Rig's own file names are accepted.
  app.get("/__rig/attachments/:id", async (c) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    const file = attachmentFile(c.req.param("id"));
    if (!file || !existsSync(file)) return c.notFound();
    const ext = file.split(".").pop() as string;
    const type = {
      png: "image/png",
      jpg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      svg: "image/svg+xml",
    }[ext];
    return c.body(readFileSync(file), 200, {
      ...MEDIA_HEADERS,
      "content-type": type ?? "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
    });
  });

  // Preview local image/SVG/HTML paths that appear in chats (T3-style inline media).
  app.get("/__rig/local-file", async (c) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    const raw = c.req.query("path") ?? "";
    const cwd = c.req.query("cwd") || undefined;
    const media = resolveLocalMedia(raw, cwd);
    if (!media) return c.notFound();
    const body = readFileSync(media.path);
    return c.body(body, 200, {
      ...MEDIA_HEADERS,
      "content-type": media.contentType,
      "cache-control": "private, max-age=60",
    });
  });

  app.use("/ws", async (c, next) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    await next();
  });

  app.get(
    "/ws",
    upgradeWebSocket((c) => {
      // Authorized above; loopback to a loopback host is this computer's own window.
      const local = isLoopbackAddress(remoteAddress(c)) && isLoopbackHost(requestHost(c));
      return {
        onOpen(_evt, ws) {
          sessions.set(ws, attachClient({ send: (data) => ws.send(data) }, local));
        },
        async onMessage(evt, ws) {
          await sessions.get(ws)?.message(String(evt.data));
        },
        onClose(_evt, ws) {
          sessions.get(ws)?.close();
          sessions.delete(ws);
        },
      };
    }),
  );

  if (opts.serveWeb) {
    if (!existsSync(WEB_DIST))
      throw new Error(`Web build not found at ${WEB_DIST}. Run \`bun run build\` first.`);
    app.use("/*", serveStatic({ root: WEB_DIST }));
    app.get("*", serveStatic({ path: `${WEB_DIST}/index.html` }));
  }

  return { app, injectWebSocket, broadcast, attachClient };
}
