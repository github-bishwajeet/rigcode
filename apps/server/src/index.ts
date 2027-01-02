import { chmodSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import {
  type ProviderId,
  type ServerInfo,
  type WriterIpc,
  WriterRequest,
} from "@rigcode/contracts";
import { AgentProcess } from "./agents/process.js";
import { DEFAULT_PORT, dataDir, migrateDefaultDataDir, VERSION } from "./config.js";
import { installCrashHandlers } from "./crash-reports.js";
import { installRigGh } from "./github-app.js";
import { loadIssueTrackersIntoEnv } from "./issue-trackers.js";
import { loadRigEnv } from "./load-env.js";

loadRigEnv();
loadIssueTrackersIntoEnv();

import { startApps } from "./apps/index.js";
import { CloudManager } from "./cloud/manager.js";
import { CloudRuntime, isCloud, loadCloudConfig, writeCloudPairing } from "./cloud/runtime.js";
import { formatChecks, runChecks } from "./doctor.js";
import { createHttpApp, setOwnPort } from "./http.js";
import { onRunningTurns } from "./keep-awake.js";
import {
  findFreePort,
  killOrphanedAgents,
  removeServerFile,
  stopPreviousServer,
  writeAgentsFile,
  writeServerFile,
} from "./lifecycle.js";
import { LOCAL_KEY, removeLocalKeyFile, writeLocalKeyFile } from "./local-key.js";
import { Orchestrator } from "./orchestrator.js";
import { ensurePairingFile, listenHost } from "./pairing.js";
import { hasParent, onParentMessage, sendToParent } from "./parent.js";
import {
  agyProvider,
  fxProvider,
  geminiProvider,
  grokProvider,
  kiroProvider,
  museProvider,
  opencodeProvider,
  piProvider,
} from "./providers/acp.js";
import { providersFingerprint } from "./providers/auth.js";
import { claudeProvider } from "./providers/claude.js";
import { codexProvider } from "./providers/codex.js";
import { cursorProvider } from "./providers/cursor.js";
import { demoProvider, loadDemoScript } from "./providers/demo.js";
import { fakeProvider } from "./providers/fake.js";
import { ProviderRegistry, upcomingProviders } from "./providers/registry.js";
import type { ProviderAdapter } from "./providers/types.js";
import { installRelay } from "./relay-host.js";
import { installRigSecret } from "./rig-secret.js";
import { Store } from "./store.js";
import { initVault, vault } from "./vault.js";
import { Writer } from "./writer.js";

const log = (s: string) => console.log(`[rig] ${s}`);

/**
 * The data folder and what's directly in it (rig.db, crash-reports.json, pairing.json, the
 * attachments, cloud and logs folders) become this user's only. Worktrees and models keep
 * their modes: they're the user's code and big downloads, already shut in by the folder.
 */
function lockDown(dir: string) {
  try {
    chmodSync(dir, 0o700);
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue;
      if (e.isFile()) chmodSync(join(dir, e.name), 0o600);
      else if (e.isDirectory() && e.name !== "worktrees" && e.name !== "bin")
        chmodSync(join(dir, e.name), 0o700);
    }
  } catch {}
}

/** When launched by the desktop app, report status over IPC. */
type ParentMessage =
  | { type: "ready"; port: number; localKey: string }
  | { type: "fatal"; message: string };
const tellParent = (msg: ParentMessage) => sendToParent(msg);

// 0. Rig used to be called Loom: move ~/.loomcode over before anything writes the data folder.
if (migrateDefaultDataDir()) log("Moved your data from ~/.loomcode to ~/.rigcode");
installCrashHandlers();

// 1. Preflight
const checks = await runChecks();
const problems = checks.filter((c) => c.status !== "ok");
if (problems.length) console.log(`\n${formatChecks(problems)}\n`);
const fatal = checks.filter((c) => c.status === "fail" && c.name !== "Claude auth");
if (fatal.length) {
  console.error("[rig] Cannot start. Fix the problems above (or run `bun run doctor`).");
  tellParent({ type: "fatal", message: formatChecks(fatal) });
  process.exit(1);
}

// 2. Storage (stop any previous Rig server first so only one process writes the DB)
// Everything Rig keeps (the database, crash reports, cloud state, attachments) is this user's
// only: the folder is closed to other accounts on this computer, and the files in it are too.
// (No process-wide umask: agents inherit it and would write the user's own repos owner-only.)
const dir = dataDir();
mkdirSync(dir, { recursive: true, mode: 0o700 });
// mkdir leaves an existing folder as it was (older Rigs made it readable by everyone).
lockDown(dir);
await stopPreviousServer(log);
await killOrphanedAgents(log);
AgentProcess.setLiveListener(writeAgentsFile);
const store = new Store(join(dir, "rig.db"));
// Decided at start, before this run adds any project: someone who used Rig before Apps keeps
// their rail, a new install starts with an empty one (apps/index.ts).
startApps(store.listProjects().length > 0);
lockDown(dir); // rig.db (and its -wal/-shm) on a first start

// 3. Server
const serveWeb = process.env.RIG_SERVE_WEB === "1";
// RIG_PROVIDER=fake: every provider is simulated (offline UI work and E2E tests).
const fake = process.env.RIG_PROVIDER === "fake";
// RIG_PROVIDER=demo with RIG_DEMO_SCRIPT: every agent plays scripted turns (product videos).
const demoScript =
  process.env.RIG_PROVIDER === "demo" && process.env.RIG_DEMO_SCRIPT
    ? loadDemoScript(process.env.RIG_DEMO_SCRIPT)
    : null;
const adapters: Partial<Record<ProviderId, ProviderAdapter>> = demoScript
  ? Object.fromEntries(
      [claudeProvider, ...upcomingProviders].map((p) => [p.id, demoProvider(p, demoScript)]),
    )
  : fake
    ? Object.fromEntries(
        [claudeProvider, ...upcomingProviders].map((p) => [
          p.id,
          { ...fakeProvider, name: `${p.name} (simulated)`, capabilities: p.capabilities },
        ]),
      )
    : {
        claude: claudeProvider,
        codex: codexProvider,
        gemini: geminiProvider,
        opencode: opencodeProvider,
        cursor: cursorProvider,
        pi: piProvider,
        kiro: kiroProvider,
        fx: fxProvider,
        grok: grokProvider,
        muse: museProvider,
        agy: agyProvider,
      };
const providers = new ProviderRegistry(adapters);
// Cloud computer: the relay keys this computer's Rig made for it, before pairing reads them.
const cloudConfig = isCloud() ? loadCloudConfig() : null;
if (isCloud() && !cloudConfig)
  log("RIG_CLOUD is set but there's no cloud config; running as a normal Rig");
if (cloudConfig) writeCloudPairing(cloudConfig, dir);
const pairing = ensurePairingFile();
const host = listenHost();
const info: ServerInfo = {
  version: VERSION,
  pid: process.pid,
  dataDir: dir,
  pairingEnabled: pairing.enabled,
  // Agent sign-in is shown live in the app's setup guide and Agents page, not as a fixed banner.
  warnings: problems
    .filter((c) => c.name !== "Claude auth")
    .map((c) => `${c.name}: ${c.detail}${c.fix ? ` — ${c.fix}` : ""}`),
};

let orchestrator!: Orchestrator;
let cloudRuntime: CloudRuntime | null = null;
const { app, injectWebSocket, broadcast, attachClient, disconnectRemote } = createHttpApp({
  onClients: (n) => cloudRuntime?.noteClients(n),
  store,
  getOrchestrator: () => orchestrator,
  info,
  serveWeb,
  getProviders: () => providers.list(),
});
// The secrets vault (vault.ts): nothing is read, and the Keychain isn't asked, until it's used.
initVault(dir);
orchestrator = new Orchestrator(store, providers, broadcast);
orchestrator.disconnectRemote = disconnectRemote;
orchestrator.recover();
// After a Rig update, skills that are on for all projects move to the newly reviewed versions.
void orchestrator.skills
  .refreshGlobal()
  .then((problems) => {
    for (const p of problems) log(`skills: ${p}`);
  })
  .catch((e) => log(`skills: ${(e as Error).message}`));
if (cloudConfig) {
  // Take in the computer's snapshot before phones see the thread list (a few minutes at most).
  cloudRuntime = new CloudRuntime(cloudConfig, store, broadcast);
  // Sign-ins from the computer change which agents are ready here.
  cloudRuntime.onSignIns = () =>
    void providers
      .refresh()
      .then((list) => broadcast({ type: "providers", providers: list }))
      .catch(() => {});
  await Promise.race([
    cloudRuntime.takeSnapshots().catch((e) => log(`cloud snapshot: ${(e as Error).message}`)),
    new Promise((r) => setTimeout(r, 180_000)),
  ]);
  cloudRuntime.start();
  orchestrator.cloudRuntime = cloudRuntime;
  const rt = cloudRuntime;
  onRunningTurns((n) => rt.noteTurns(n));
  log("Running as the cloud computer");
} else {
  const cloud = new CloudManager(store, broadcast);
  cloud.start();
  orchestrator.cloud = cloud;
  // The desktop app says when the computer is about to sleep or quit: snapshot right away.
  onParentMessage((raw) => {
    const msg = raw as { type?: string } | null;
    if (msg?.type === "sleep") void cloud.syncAll("sleep").catch(() => {});
  });
}
// Writing help: the desktop app asks for the text to put in a field in another app.
{
  const writer = new Writer(providers);
  onParentMessage((raw) => {
    const msg = raw as WriterIpc;
    if (msg?.type === "writer.cancel") writer.cancel(msg.id);
    if (msg?.type !== "writer.write") return;
    const parsed = WriterRequest.safeParse(msg.request);
    const reply = (r: Omit<Extract<WriterIpc, { type: "writer.result" }>, "type" | "id">) =>
      sendToParent({ type: "writer.result", id: msg.id, ...r } satisfies WriterIpc);
    if (!parsed.success) return reply({ error: "Bad request" });
    writer.write(msg.id, parsed.data).then(
      (r) => reply(r),
      (e: Error) => reply({ error: e.name === "AbortError" ? "Stopped" : e.message }),
    );
  });
}
// Detect installed agents in the background; clients get the result when it's ready.
let lastProviders = "";
const publishProviders = async () => {
  const list = await providers.refresh();
  const next = providersFingerprint(list);
  if (next === lastProviders) return list;
  lastProviders = next;
  broadcast({ type: "providers", providers: list });
  return list;
};
void publishProviders();
// Re-check sign-in periodically so an expired login shows up without clicking "Check again".
const AUTH_POLL_MS = 90_000;
const authPoll = setInterval(() => void publishProviders().catch(() => {}), AUTH_POLL_MS);
authPoll.unref?.();

let port = await findFreePort(DEFAULT_PORT);
if (port !== DEFAULT_PORT) log(`Port ${DEFAULT_PORT} is busy, using ${port} instead.`);

const server = createAdaptorServer({ fetch: app.fetch });
injectWebSocket(server);
installRelay(attachClient);
await new Promise<void>((resolve, reject) => {
  let retries = 5;
  server.on("error", async (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE" && retries-- > 0) {
      port = await findFreePort(port + 1);
      server.listen(port, host);
    } else reject(err);
  });
  server.on("listening", () => resolve());
  server.listen(port, host);
});
orchestrator.port = port;
setOwnPort(port);
orchestrator.bindHost = host;
info.port = port;
// Agents started from here get `rig-gh` on their PATH (posts as rig-code[bot]).
try {
  installRigSecret(installRigGh(port));
} catch (err) {
  console.error("[rig] couldn't set up rig-gh:", (err as Error).message);
}
writeServerFile(port);
// The window's key (local-key.ts): the desktop app gets it here; anything else on this computer
// (`bun dev`'s Vite, `bun start` in a browser) from a file only this user can read.
if (!hasParent()) writeLocalKeyFile();
tellParent({ type: "ready", port, localKey: LOCAL_KEY });
log(
  `Server ready on http://127.0.0.1:${port} (bind ${host}${pairing.enabled ? ", mobile pairing on" : ""}${fake ? ", simulated providers" : ""}, data: ${dir})`,
);
// Not the desktop app: the browser gets the window's key from the link (it moves it out of the
// address bar). The desktop app opens its own window with the key.
if (serveWeb && !hasParent()) log(`Open Rig: http://127.0.0.1:${port}/#key=${LOCAL_KEY}`);
if (pairing.enabled)
  log("Mobile clients: scan the pairing code in Settings → Mobile (end-to-end encrypted on Wi‑Fi)");

// 4. Clean shutdown
// tsx watch force-kills after ~1s if we linger — exit well under that.
let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal} received, stopping…`);
  // Exit 0: SIGTERM from tsx reload / another Rig taking the port is normal, not a crash.
  const force = setTimeout(() => {
    AgentProcess.killAll();
    process.exit(0);
  }, 750);
  force.unref?.();
  clearInterval(authPoll);
  try {
    await Promise.race([
      orchestrator.shutdown(),
      new Promise<void>((r) => {
        const t = setTimeout(r, 400);
        t.unref?.();
      }),
    ]);
  } catch {
    // Best-effort; force timer still fires.
  }
  AgentProcess.killAll();
  vault()?.flush();
  removeServerFile();
  removeLocalKeyFile();
  // Drop open sockets so close() isn't held by WebSocket clients / keep-alives.
  (server as { closeAllConnections?: () => void }).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  try {
    store.close();
  } catch {}
  clearTimeout(force);
  process.exit(0);
};
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("exit", () => {
  removeServerFile();
  removeLocalKeyFile();
  AgentProcess.killAll();
});
// Desktop app quit or crashed: don't linger as an orphan.
process.on("disconnect", () => void shutdown("parent exit"));
