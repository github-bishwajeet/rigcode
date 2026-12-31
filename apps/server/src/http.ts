import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, sep } from "node:path";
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
import { agentKeyScope, insideRoot, realPath } from "./agent-key.js";
import { APP_ID, dataDir, VERSION } from "./config.js";
import { attachmentFile, resolveLocalMedia } from "./files.js";
import { githubRemote } from "./github.js";
import { githubApp } from "./github-app.js";
import { LanConnection } from "./lan-host.js";
import { LOCAL_KEY } from "./local-key.js";
import { type Orchestrator, UserError } from "./orchestrator.js";
import { lanSecrets, loadPairing } from "./pairing.js";
import type { Store } from "./store.js";

const WEB_DIST =
  process.env.RIG_WEB_DIR ?? fileURLToPath(new URL("../../web/dist", import.meta.url));

/** The port Rig's own page is served from; set once the server is listening. */
let ownPort = 0;
export function setOwnPort(port: number) {
  ownPort = port;
}
/**
 * The Vite dev server's port, trusted only when the server was started by `bun dev` (which sets
 * RIG_DEV=1): otherwise anything listening on 5173 could pass for Rig's page.
 */
const devPorts = () =>
  process.env.RIG_DEV === "1" && process.env.RIG_SERVE_WEB !== "1" ? [5173] : [];

/**
 * Only Rig's own page may connect: a loopback origin on Rig's port (or the dev server's). Any
 * other origin, including other local ports (an untrusted repo's dev server), is refused.
 */
export function isAllowedOrigin(origin: string | undefined, port = ownPort): boolean {
  // Non-browser clients (tools, tests); they still need the local key (authorizeClient).
  if (!origin) return true;
  try {
    const u = new URL(origin);
    const p = Number(u.port || (u.protocol === "https:" ? 443 : 80));
    const loopback =
      u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
    return loopback && u.protocol === "http:" && (p === port || devPorts().includes(p) || !port);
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

/** How a client got in: this computer's window, a paired phone on the Wi‑Fi, or the relay. */
export type ClientKind = "local" | "lan" | "relay";

/** The local key a request carries (see local-key.ts). */
function presentedLocalKey(c: Context): string {
  return c.req.header("x-rig-local-key") ?? c.req.query("key") ?? "";
}

/**
 * Only this computer's own window may use `/ws` and the `/__rig/*` routes: a loopback connection,
 * to a loopback host, from an allowed origin, carrying this launch's local key (local-key.ts).
 * Being on loopback isn't enough: any program on this computer can connect there.
 *
 * Phones never come here: on the Wi‑Fi they use the end-to-end encrypted `/lan` socket (the old
 * `/ws?token=` and `?clerkJwt=` sign-ins sent their secret in clear and are refused), and away
 * from it the relay.
 */
export async function authorizeClient(c: Context): Promise<Response | null> {
  const address = remoteAddress(c);
  const origin = c.req.header("origin");
  if (!isLoopbackAddress(address) || !isLoopbackHost(requestHost(c))) {
    return c.text(
      "This Rig only accepts encrypted connections from phones. Update Rig on your phone and pair it again (Settings → Mobile on your computer).",
      403,
    );
  }
  if (!isAllowedOrigin(origin)) return c.text("Forbidden origin", 403);
  if (!origin && fromAnotherSite(c)) return c.text("Forbidden", 403);
  if (!sameSecret(presentedLocalKey(c), LOCAL_KEY)) return c.text("Unauthorized", 401);
  return null;
}

/** What `/__rig/discover` shows of the linked account: a salted hash, never the id itself. */
export function accountHash(salt: string, userId: string): string {
  return createHash("sha256").update(`${salt}:${userId}`).digest("hex");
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
const secretBudget = new Budget(120);

/** Whether `cwd` (resolved through symlinks) is inside one of Rig's projects or its worktrees folder. */
export function isRigFolder(cwd: string, projects: { path: string }[]): boolean {
  const at = realPath(cwd);
  const within = (dir: string) => {
    const d = realPath(dir);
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
  type Peer = { send(data: string): void; close?(): void };
  const clients = new Set<Peer>();
  const kinds = new Map<Peer, ClientKind>();

  /**
   * One connected app: gets the snapshot, then its commands are answered. Used for the window's
   * WebSocket and phones' encrypted LAN sockets here, and for phones coming in through the relay
   * (relay-host.ts). `kind` is how it got in; only "local" is this computer's own window.
   */
  const attachClient = (peer: Peer, kind: ClientKind = "relay") => {
    const local = kind === "local";
    clients.add(peer);
    kinds.set(peer, kind);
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
          const result = await opts
            .getOrchestrator()
            .handle(parsed.data.command, { local, via: kind });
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
        if (!clients.delete(peer)) return;
        kinds.delete(peer);
        opts.onClients?.(clients.size);
      },
    };
  };

  /**
   * Drops every phone and browser (on the Wi‑Fi and through the relay), keeping this computer's
   * own windows: after "New code" or signing out, nothing already connected may stay on.
   */
  const disconnectRemote = () => {
    let n = 0;
    for (const [peer, kind] of [...kinds]) {
      if (kind === "local") continue;
      clients.delete(peer);
      kinds.delete(peer);
      n++;
      try {
        peer.close?.();
      } catch {}
    }
    if (n) opts.onClients?.(clients.size);
    return n;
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
  /**
   * Unauthenticated LAN probe: lets a phone find this computer on the Wi‑Fi. Anyone there can
   * ask, so the account isn't named: a phone signed into the same account can check a salted hash
   * of its own user id against `accountMatch` (a fresh salt each time, so it can't be tracked).
   */
  app.get("/__rig/discover", (c) => {
    const account = loadAccount();
    const pairing = loadPairing();
    const salt = randomBytes(16).toString("hex");
    return c.json({
      app: APP_ID,
      version: VERSION,
      port: opts.info.port ?? (Number((c.req.header("host") ?? "").split(":")[1]) || 4580),
      name: hostname(),
      accountUserId: null,
      accountEmail: null,
      accountMatch: account?.userId ? { salt, hash: accountHash(salt, account.userId) } : null,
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
    const scope = agentKeyScope(c.req.header("x-rig-agent-key") ?? "");
    if (!scope) return c.text("", 403);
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
    // …and, for an agent started in a project or worktree, only inside that one: an agent can't
    // name another Rig project's folder to act there as the bot.
    const known =
      cwd !== "" &&
      isRigFolder(cwd, opts.store.listProjects()) &&
      (scope.root === null || insideRoot(cwd, scope.root));
    const repo = known && here && (!named || named === here.toLowerCase()) ? here : null;
    const token = repo ? await githubApp.botToken(repo).catch(() => null) : null;
    console.log(
      `[rig-gh] ${token ? "bot token" : "no token"} for ${repo ?? (named || "?")} (${cwd || "no folder"})`,
    );
    return token ? c.text(token, 200, { "cache-control": "no-store" }) : c.text("", 404);
  });
  /**
   * `rig-secret` (run by agents on this computer): the vault's secrets for the project the agent
   * works in. Guarded like the rig-gh token: loopback only, this launch's agent key, a budget.
   * A key bound to one folder (agent-key.ts) only reaches that folder's project.
   */
  app.post("/__rig/secrets", async (c) => {
    if (!isLoopbackAddress(remoteAddress(c))) return c.text("", 403);
    const scope = agentKeyScope(c.req.header("x-rig-agent-key") ?? "");
    if (!scope) return c.text("", 403);
    if (!secretBudget.take()) return c.text("Too many requests. Try again in a minute.", 429);
    const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
    const field = (k: string) => (typeof form[k] === "string" ? (form[k] as string) : "");
    const r = opts.getOrchestrator().agentSecrets({
      op: field("op"),
      cwd: field("cwd"),
      root: scope.root,
      name: field("name").trim(),
      value: field("value"),
      service: field("service").trim().slice(0, 60),
      note: field("note").trim().slice(0, 500),
      shell: field("shell"),
    });
    return c.text(r.body, r.status as 200, { "cache-control": "no-store" });
  });
  app.get("/__rig/server", async (c) => {
    const denied = await authorizeClient(c);
    if (denied) return denied;
    return c.json({ wsUrl: `ws://${c.req.header("host")}/ws` }, 200, {
      "cache-control": "no-store",
    });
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
    upgradeWebSocket(() => {
      // Authorized above: only this computer's own window gets this far.
      return {
        onOpen(_evt, ws) {
          sessions.set(
            ws,
            attachClient({ send: (data) => ws.send(data), close: () => ws.close() }, "local"),
          );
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

  /** Phones on the Wi‑Fi: end-to-end encrypted, keyed by the pairing secret (lan-host.ts). */
  const lanConnections = new WeakMap<WSContext, LanConnection>();
  app.use("/lan", async (c, next) => {
    const address = remoteAddress(c);
    if (!loadPairing().enabled) return c.text("Mobile pairing is off", 403);
    if (isLockedOut(address)) return c.text("Too many attempts. Try again in a few minutes.", 429);
    await next();
  });
  app.get(
    "/lan",
    upgradeWebSocket((c) => {
      const address = remoteAddress(c);
      return {
        onOpen(_evt, ws) {
          lanConnections.set(
            ws,
            new LanConnection(
              { send: (data) => ws.send(data as Uint8Array<ArrayBuffer>), close: () => ws.close() },
              lanSecrets(),
              (send) => attachClient({ send, close: () => ws.close() }, "lan"),
              () => recordFailure(address),
            ),
          );
        },
        onMessage(evt, ws) {
          const data = evt.data;
          lanConnections
            .get(ws)
            ?.receive(typeof data === "string" ? data : new Uint8Array(data as ArrayBuffer));
        },
        onClose(_evt, ws) {
          lanConnections.get(ws)?.close();
          lanConnections.delete(ws);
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

  return { app, injectWebSocket, broadcast, attachClient, disconnectRemote };
}
