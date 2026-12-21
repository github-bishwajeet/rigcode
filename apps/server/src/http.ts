import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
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
import { APP_ID, VERSION } from "./config.js";
import { attachmentFile, resolveLocalMedia } from "./files.js";
import { githubRemote } from "./github.js";
import { AGENT_KEY, githubApp } from "./github-app.js";
import { type Orchestrator, UserError } from "./orchestrator.js";
import { loadPairing } from "./pairing.js";
import type { Store } from "./store.js";

const WEB_DIST =
  process.env.RIG_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

/** Only pages served from this machine may connect (blocks drive-by websites). */
export function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return true; // non-browser clients (CLI, tests, React Native)
  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  } catch {
    return false;
  }
}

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
  const attachClient = (peer: { send(data: string): void }) => {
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
          const result = await opts.getOrchestrator().handle(parsed.data.command);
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
      accountUserId: account?.userId ?? null,
      accountEmail: account?.email ?? null,
      pairingEnabled: pairing.enabled,
    });
  });
  /**
   * `rig-gh` (run by agents on this computer) asks for a rig-code[bot] token for the repo it's
   * in. Only callers that know the per-launch key Rig gives its agents get an answer.
   */
  app.post("/__rig/github-app/token", async (c) => {
    if (!sameSecret(c.req.header("x-rig-agent-key") ?? "", AGENT_KEY)) return c.text("", 403);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const named = String(form.repo ?? "").trim();
    const cwd = String(form.cwd ?? "");
    const repo = /^[\w.-]+\/[\w.-]+$/.test(named)
      ? named
      : cwd
        ? await githubRemote(cwd)
            .then((r) => (r ? `${r.repo.owner}/${r.repo.repo}` : null))
            .catch(() => null)
        : null;
    const token = repo ? await githubApp.botToken(repo).catch(() => null) : null;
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
    const headers: Record<string, string> = {
      "content-type": media.contentType,
      "cache-control": "private, max-age=60",
    };
    if (media.contentType.startsWith("text/html"))
      headers["content-security-policy"] = "sandbox allow-same-origin";
    return c.body(body, 200, headers);
  });

  app.use("/ws", async (c, next) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    await next();
  });

  app.get(
    "/ws",
    upgradeWebSocket(() => ({
      onOpen(_evt, ws) {
        sessions.set(ws, attachClient({ send: (data) => ws.send(data) }));
      },
      async onMessage(evt, ws) {
        await sessions.get(ws)?.message(String(evt.data));
      },
      onClose(_evt, ws) {
        sessions.get(ws)?.close();
        sessions.delete(ws);
      },
    })),
  );

  if (opts.serveWeb) {
    if (!existsSync(WEB_DIST))
      throw new Error(`Web build not found at ${WEB_DIST}. Run \`bun run build\` first.`);
    app.use("/*", serveStatic({ root: WEB_DIST }));
    app.get("*", serveStatic({ path: `${WEB_DIST}/index.html` }));
  }

  return { app, injectWebSocket, broadcast, attachClient };
}
