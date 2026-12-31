import { execFile } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, release } from "node:os";
import { join, resolve } from "node:path";
import {
  type CrashReport,
  crashMessage,
  crashPlatform,
  scrubStack,
} from "@rigcode/contracts/crash";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  powerMonitor,
  session,
  shell,
  type UtilityProcess,
  utilityProcess,
} from "electron";
import { locate } from "./location";
import { install, Runtime, type RuntimeState, readSpec } from "./runtime";
import { loadShellEnv } from "./shell-env";
import { Updater, type UpdateState } from "./updater";
import { WritingHelp } from "./writer";

const isDev = !app.isPackaged;
// A packaged Rig never opens a debugging port (its fuses already ignore --inspect and
// NODE_OPTIONS), so nothing can drive its pages from outside.
if (
  !isDev &&
  (app.commandLine.hasSwitch("remote-debugging-port") ||
    app.commandLine.hasSwitch("remote-debugging-pipe"))
)
  app.exit(1);
/**
 * The macOS window buttons, centred on the UI's 52px title bar (web: .titlebar, h-[52px]). Their
 * right end stays left of the 84px the title bars leave free (web: .titlebar-mac-inset).
 */
const TRAFFIC_LIGHTS = { x: 16, y: 18 };
const DEV_URL = process.env.RIG_DEV_URL ?? "http://127.0.0.1:5173";

/**
 * Rig's own page (the server it started, or the dev server). Other local ports could be anything,
 * such as a repo's dev server, and mustn't get the window's preload bridge.
 */
function isRigOrigin(url: string) {
  try {
    const { origin } = new URL(url);
    return origin === new URL(appBaseUrl()).origin || (isDev && origin === new URL(DEV_URL).origin);
  } catch {
    return false;
  }
}

/** Opens a link in the system handler: only web pages and email, never file:, javascript: or apps. */
function openExternalSafe(url: string) {
  try {
    const { protocol } = new URL(url);
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:")
      void shell.openExternal(url);
  } catch {}
}

/**
 * Google/GitHub/Clerk run in the system browser so saved passwords and passkeys work.
 * The app stays on loopback and receives `rigcode://oauth-callback` when Clerk is done.
 * Windows only ever show Rig's own pages (they carry the preload bridge): everything else is
 * denied, and http, https and mailto links go to the system instead.
 */
function attachOauthGuards(contents: Electron.WebContents) {
  contents.setWindowOpenHandler(({ url }) => {
    openExternalSafe(url);
    return { action: "deny" };
  });
  const guard = (e: Electron.Event, url: string) => {
    if (isRigOrigin(url)) return;
    e.preventDefault();
    openExternalSafe(url);
  };
  contents.on("will-navigate", guard);
  // A Rig page that redirects elsewhere mustn't take the bridge with it either.
  contents.on("will-redirect", guard);
}

/**
 * The IPC bridge answers Rig's own pages only. The windows can't leave Rig's origin
 * (attachOauthGuards), but a frame from anywhere else must not reach the bridge either way.
 */
function handleFromRig(
  channel: string,
  listener: (e: Electron.IpcMainInvokeEvent, ...args: unknown[]) => unknown,
) {
  ipcMain.handle(channel, (e, ...args: unknown[]) => {
    const url = e.senderFrame?.url;
    if (!url || !isRigOrigin(url)) {
      log(`refused ${channel} from ${url ? new URL(url).origin : "a closed frame"}`);
      return null;
    }
    return listener(e, ...args);
  });
}

/**
 * What Rig's pages may use: notifications, copying, a video's full screen button, and the
 * microphone (audio only) for voice input. Everything else (camera, location, USB, MIDI…) and
 * every other origin is refused without asking.
 */
const RIG_PERMISSIONS = new Set([
  "notifications",
  "clipboard-sanitized-write",
  "fullscreen",
  "media",
]);

function guardPermissions(s: Electron.Session) {
  s.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const audioOnly =
      permission !== "media" ||
      ("mediaTypes" in details && (details.mediaTypes ?? []).every((t) => t === "audio"));
    callback(RIG_PERMISSIONS.has(permission) && audioOnly && isRigOrigin(details.requestingUrl));
  });
  s.setPermissionCheckHandler(
    (_wc, permission, origin) => RIG_PERMISSIONS.has(permission) && isRigOrigin(origin),
  );
}

function registerRigProtocol() {
  if (process.defaultApp) {
    const appPath = process.argv[1];
    if (appPath) app.setAsDefaultProtocolClient("rigcode", process.execPath, [resolve(appPath)]);
  } else {
    app.setAsDefaultProtocolClient("rigcode");
  }
}

function isClerkOauthDeepLink(url: string) {
  try {
    const u = new URL(url);
    if (u.protocol !== "rigcode:") return false;
    const id = `${u.hostname}${u.pathname}`.replace(/\/+$/, "").replace(/^\/+/, "");
    return id === "oauth-callback";
  } catch {
    return false;
  }
}

function httpUrlForClerkDeepLink(url: string) {
  const incoming = new URL(url);
  const base = new URL(serverUrl ?? (isDev ? DEV_URL : "http://127.0.0.1:4580"));
  base.pathname = "/";
  // Keep Clerk query params, and bust the URL so Chromium always does a full load.
  // Hash-only changes on an already-open `/` do not remount React, so Account stays signed out.
  base.search = incoming.search;
  base.searchParams.set("clerk_handoff", String(Date.now()));
  base.hash = incoming.hash;
  return base.toString();
}

function applyClerkDeepLink(url: string) {
  if (!isClerkOauthDeepLink(url)) return;
  const target = httpUrlForClerkDeepLink(url);
  log(`clerk oauth callback → ${target}`);
  if (!win) {
    pendingClerkDeepLink = url;
    return;
  }
  void win.loadURL(target).then(() => {
    if (win?.isMinimized()) win.restore();
    win?.show();
    win?.focus();
  });
}
const dataDir = process.env.RIG_DATA_DIR ?? defaultDataDir();
const logFile = join(dataDir, "logs", "desktop.log");

/**
 * Saves a crash report for the server to send (apps/server/src/crash-reports.ts), unless the
 * person said no to crash reports. Scrubbed here, before it touches the disk.
 */
function recordCrash(error: unknown) {
  try {
    const consent = JSON.parse(readFileSync(join(dataDir, "crash-reports.json"), "utf8"));
    if (consent?.on === false) return;
  } catch {}
  try {
    const home = homedir();
    const report: CrashReport = {
      source: "desktop",
      message: crashMessage(error, home),
      stack: scrubStack(error instanceof Error ? error.stack : undefined, home),
      version: app.getVersion(),
      platform: crashPlatform(process.platform),
      at: Date.now(),
    };
    mkdirSync(join(dataDir, "crashes"), { recursive: true });
    writeFileSync(join(dataDir, "crashes", `${report.at}-desktop.json`), JSON.stringify(report));
  } catch {}
}

// Electron shows a dialog for these and keeps running; do the same, after saving a report.
process.on("uncaughtException", (error) => {
  recordCrash(error);
  log(`uncaught: ${error.stack ?? error.message}`);
  if (app.isReady()) dialog.showErrorBox("Rig", String(error.message ?? error));
});

/** ~/.rigcode, moved over from ~/.loomcode (the app's old name) on first start. Mirrors
 *  migrateLegacyDataDir in apps/server/src/config.ts; must run before anything writes the folder. */
function defaultDataDir(): string {
  const dir = join(homedir(), ".rigcode");
  const legacy = join(homedir(), ".loomcode");
  if (!existsSync(dir) && existsSync(legacy)) {
    try {
      renameSync(legacy, dir);
      for (const suffix of ["", "-wal", "-shm"]) {
        const old = join(dir, `loom.db${suffix}`);
        if (existsSync(old)) renameSync(old, join(dir, `rig.db${suffix}`));
      }
      symlinkSync(dir, legacy, process.platform === "win32" ? "junction" : undefined);
    } catch {
      // Best effort: start fresh rather than refuse to open.
    }
  }
  return dir;
}

let win: BrowserWindow | null = null;
/** Detached thread / group windows keyed by `thread:…` or `group:…`. */
const popOutWindows = new Map<string, BrowserWindow>();
const runtimeDir = join(dataDir, "runtime");
/** The Claude binary, downloaded on first launch. Null in dev, where the SDK's own copy is used. */
const runtimeSpec = isDev ? null : readSpec(app.getAppPath());
const runtime = runtimeSpec
  ? new Runtime(
      runtimeDir,
      runtimeSpec,
      (state: RuntimeState) => win?.webContents.send("rig:runtime", state),
      (line) => log(line),
    )
  : null;
const updater = new Updater(
  join(dataDir, "updates"),
  (state: UpdateState) => win?.webContents.send("rig:update", state),
  (line) => log(line),
  // A new version that needs a different Claude binary gets it before the update is offered.
  async (staged, progress) => {
    const spec = readSpec(join(staged, "Contents", "Resources", "app"));
    if (!spec) return;
    await install(runtimeDir, spec, log, (s) => {
      if (s.status === "downloading") progress(s.received, s.total);
    });
  },
);
let server: UtilityProcess | null = null;
/** Writing help in other apps' text fields (src/writer.ts). */
const writer = new WritingHelp(
  dataDir,
  (msg) => {
    try {
      if (!server) return false;
      server.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  },
  (line) => log(`[writer] ${line}`),
);
let quitting = false;
/** Avoid stacking crash dialogs (and a second one while Restart is booting). */
let crashDialogOpen = false;
const recentLogs: string[] = [];

function log(line: string) {
  recentLogs.push(line);
  if (recentLogs.length > 200) recentLogs.shift();
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
  } catch {}
}

/**
 * Native macOS alert detail can grow taller than the screen when it includes stack traces,
 * leaving Restart/Quit below the fold with no scroll. Keep it short; full lines stay in the log file.
 */
function shortCrashDetail(lines: string[]) {
  const clipped = lines.slice(-5).map((l) => {
    const one = l.replace(/\s+/g, " ").trim();
    return one.length > 96 ? `${one.slice(0, 93)}…` : one;
  });
  const body = clipped.filter(Boolean).join("\n");
  const hint = "Full log: Settings → Reveal data folder → logs.";
  if (!body) return hint;
  return `${body.length > 320 ? `${body.slice(0, 317)}…` : body}\n\n${hint}`;
}

// The app icon's stamped R, small enough to inline.
const LOADING_MARK = `<svg width="48" height="48" viewBox="0 0 1024 1024" style="display:block">
<defs><linearGradient id="mk" gradientUnits="userSpaceOnUse" x1="724" y1="300" x2="300" y2="724"><stop offset="0" stop-color="#0071e3"/><stop offset="0.5" stop-color="#0071e3"/><stop offset="0.5" stop-color="#fff"/><stop offset="1" stop-color="#fff"/></linearGradient></defs>
<rect width="1024" height="1024" rx="228" fill="#000" stroke="#333" stroke-width="8"/>
<path fill="url(#mk)" fill-rule="evenodd" d="M300 300H724V724H300Z M456 384H580V472H456Z M456 724V590L590 724Z M724 520L640 590L724 660Z"/></svg>`;

const LOADING_HTML = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;
background:#0a0a0a;color:#a3a3a3;font:14px -apple-system,system-ui,sans-serif;-webkit-app-region:drag">
${LOADING_MARK}</body></html>`)}`;

/**
 * The Glass style: the system frosts the desktop behind the window and the page lets it show.
 * macOS has vibrancy everywhere; Windows has acrylic from Windows 11 22H2 (build 22621). Anywhere
 * else the page draws its own backdrop instead, so this says whether it worked.
 */
function setGlass(w: BrowserWindow, on: boolean): boolean {
  const solid = "#0a0a0a";
  if (process.platform === "darwin") {
    // "sidebar" is the clearest of the window materials; "under-window" reads as a flat grey.
    w.setVibrancy(on ? "sidebar" : null);
    w.setBackgroundColor(on ? "#00000000" : solid);
    return on;
  }
  const build = Number(release().split(".")[2] ?? 0);
  if (process.platform === "win32" && build >= 22621) {
    w.setBackgroundMaterial(on ? "acrylic" : "none");
    w.setBackgroundColor(on ? "#00000000" : solid);
    return on;
  }
  return false;
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 820,
    minHeight: 520,
    title: "Rig",
    backgroundColor: "#0a0a0a",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: TRAFFIC_LIGHTS,
    // The Glass style's system glass stays glass when the window isn't in front.
    visualEffectState: "active",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // Keeps Clerk client cookies across Google/GitHub navigations in the same window.
      partition: "persist:rig",
    },
  });
  win.once("ready-to-show", () => win?.show());
  reloadAfterCrash(win);
  win.on("closed", () => {
    win = null;
    // Writing help's floating button is a window too: quit once only it is left (not on macOS).
    if (process.platform !== "darwin" && BrowserWindow.getAllWindows().every((w) => writer.owns(w)))
      app.quit();
  });

  void win.loadURL(LOADING_HTML);
}

/**
 * Reloads a window whose page crashed or was killed, so it doesn't sit blank. At most once a
 * minute per window: a page that crashes straight away again is left alone instead of looping.
 */
function reloadAfterCrash(w: BrowserWindow) {
  let lastReload = 0;
  w.webContents.on("render-process-gone", (_e, details) => {
    if (details.reason === "clean-exit") return;
    recordCrash(`Window process gone: ${details.reason}`);
    if (w.isDestroyed() || Date.now() - lastReload < 60_000) return;
    lastReload = Date.now();
    log(`window page gone (${details.reason}), reloading`);
    w.webContents.reload();
  });
}

function appBaseUrl(): string {
  return serverUrl ?? (isDev ? DEV_URL : "http://127.0.0.1:4580");
}

function popOutKey(opts: { threadId?: string; groupId?: string }): string | null {
  const groupId = typeof opts.groupId === "string" ? opts.groupId.trim() : "";
  const threadId = typeof opts.threadId === "string" ? opts.threadId.trim() : "";
  if (groupId) return `group:${groupId}`;
  if (threadId) return `thread:${threadId}`;
  return null;
}

function buildPopOutUrl(opts: { threadId?: string; groupId?: string }): string {
  const url = new URL(appBaseUrl());
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  url.searchParams.set("popout", "1");
  const threadId = typeof opts.threadId === "string" ? opts.threadId.trim() : "";
  const groupId = typeof opts.groupId === "string" ? opts.groupId.trim() : "";
  if (threadId) url.searchParams.set("threadId", threadId);
  if (groupId) url.searchParams.set("groupId", groupId);
  return url.toString();
}

/**
 * Open (or focus) a detached BrowserWindow for a thread and/or group.
 * Loads the same app with `?popout=1&threadId=&groupId=` so the UI can focus that thread.
 */
function openPopOutWindow(opts: { threadId?: string; groupId?: string }): {
  ok: boolean;
  reused?: boolean;
  error?: string;
} {
  const key = popOutKey(opts);
  if (!key) return { ok: false, error: "threadId or groupId is required" };

  const existing = popOutWindows.get(key);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return { ok: true, reused: true };
  }

  const child = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 480,
    minHeight: 360,
    title: "Rig",
    backgroundColor: "#0a0a0a",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: TRAFFIC_LIGHTS,
    // The Glass style's system glass stays glass when the window isn't in front.
    visualEffectState: "active",
    show: false,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      partition: "persist:rig",
    },
  });
  popOutWindows.set(key, child);
  reloadAfterCrash(child);
  child.once("ready-to-show", () => child.show());
  child.on("closed", () => {
    if (popOutWindows.get(key) === child) popOutWindows.delete(key);
  });
  const target = buildPopOutUrl(opts);
  log(`pop-out → ${target}`);
  void child.loadURL(target).catch((err) => {
    log(`pop-out load failed: ${(err as Error).message}`);
  });
  return { ok: true, reused: false };
}

/** Loads a URL, retrying while the dev server is still starting. */
async function loadWhenReady(url: string, attempts = 60) {
  for (let i = 0; i < attempts; i++) {
    try {
      await win?.loadURL(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  dialog.showErrorBox("Rig", `Could not load ${url}. Is \`bun dev\` running?`);
}

/**
 * Starts the bundled Rig server in an Electron utility process: Electron's own Node, without the
 * ELECTRON_RUN_AS_NODE switch (that fuse is off in packaged builds, so nothing else can run
 * arbitrary scripts as Rig and borrow its macOS permissions). The server talks back over
 * `process.parentPort` (apps/server/src/parent.ts).
 */
function startServer(env: NodeJS.ProcessEnv): Promise<number> {
  const appDir = app.getAppPath();
  return new Promise((resolve, reject) => {
    const child = utilityProcess.fork(join(appDir, "server", "index.mjs"), [], {
      cwd: appDir,
      serviceName: "Rig Server",
      env: {
        ...env,
        RIG_SERVE_WEB: "1",
        RIG_WEB_DIR: join(appDir, "web"),
        RIG_DATA_DIR: dataDir,
        ...(runtime ? { RIG_CLAUDE_BIN: runtime.claudePath } : {}),
      },
      stdio: "pipe",
    });
    server = child;
    let settled = false;
    const onOutput = (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n")) if (line.trim()) log(line);
    };
    child.stdout?.on("data", onOutput);
    child.stderr?.on("data", onOutput);
    child.on(
      "message",
      (msg: { type: string; port?: number; message?: string; localKey?: string }) => {
        writer.onServerMessage(msg);
        if (msg.type === "ready" && msg.port && !settled) {
          settled = true;
          localKey = msg.localKey ?? null;
          resolve(msg.port);
        } else if (msg.type === "fatal" && !settled) {
          settled = true;
          reject(new Error(msg.message ?? "Rig server failed to start"));
        }
      },
    );
    child.on("error", (type, location) => log(`server error: ${type} at ${location}`));
    child.on("exit", (code) => {
      if (server === child) server = null;
      log(`server exited (code ${code})`);
      // Exit 1 is an error the server caught and reported itself; anything else unexpected
      // (a native crash, being killed) is worth a report.
      if (code !== 0 && code !== 1 && !quitting && settled)
        recordCrash(`Server exited with ${code}`);
      if (!settled) {
        settled = true;
        reject(new Error(recentLogs.slice(-15).join("\n") || `Server exited with code ${code}`));
      } else if (!quitting) void onServerCrash(env);
    });
  });
}

async function onServerCrash(env: NodeJS.ProcessEnv) {
  if (quitting || crashDialogOpen) return;
  crashDialogOpen = true;
  try {
    const opts: Electron.MessageBoxOptions = {
      type: "error",
      title: "Rig",
      message: "Rig's background server stopped unexpectedly.",
      detail: shortCrashDetail(recentLogs),
      buttons: ["Restart", "Quit"],
      defaultId: 0,
      cancelId: 1,
      noLink: true,
    };
    // Prefer a window-attached sheet when possible; never dump unbounded log text (see shortCrashDetail).
    const { response } = win
      ? await dialog.showMessageBox(win, opts)
      : await dialog.showMessageBox(opts);
    if (response !== 0) {
      quitting = true;
      app.quit();
      return;
    }
    await boot(env);
  } finally {
    crashDialogOpen = false;
  }
}

let serverUrl: string | null = null;
/** The server's per-launch key for this computer's own windows (from its "ready" message). */
let localKey: string | null = null;
let pendingClerkDeepLink: string | null = null;

async function boot(env: NodeJS.ProcessEnv) {
  if (isDev) await loadWhenReady(DEV_URL);
  else {
    try {
      // Reuse the running server (e.g. window reopened from the Dock on macOS).
      if (!server || !serverUrl) serverUrl = `http://127.0.0.1:${await startServer(env)}`;
      await win?.loadURL(serverUrl);
    } catch (err) {
      dialog.showErrorBox(
        "Rig couldn't start",
        shortCrashDetail([(err as Error).message ?? "Unknown error"]),
      );
      quitting = true;
      app.quit();
      return;
    }
  }
  if (pendingClerkDeepLink) {
    const url = pendingClerkDeepLink;
    pendingClerkDeepLink = null;
    applyClerkDeepLink(url);
  }
}

/** System Settings panes the setup guide can open directly. */
const SETTINGS_PANES: Record<string, string> = {
  "files-and-folders":
    "x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders",
  "full-disk-access": "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  security: "x-apple.systempreferences:com.apple.preference.security?Security",
};

/** The only commands the UI may open in Terminal: the install and sign-in steps Rig suggests. */
const SETUP_COMMANDS = [
  /^xcode-select --install$/,
  /^claude auth login$/,
  /^claude auth logout$/,
  /^codex login$/,
  /^codex logout$/,
  /^gemini$/,
  /^pi$/,
  /^muse$/,
  /^agy$/,
  /^opencode auth login$/,
  /^opencode auth logout$/,
  /^kiro-cli (login|logout)$/,
  /^fx (login|logout|upgrade)$/,
  /^grok (login|logout|update)$/,
  /^cursor-agent (login|logout|update)$/,
  /^npm install -g (@openai\/codex|@google\/gemini-cli|opencode-ai)(@latest)?$/,
  /^npm install -g @earendil-works\/pi-coding-agent(@latest)?( pi-acp(@latest)?)?$/,
  /^npm install -g pi-acp(@latest)?$/,
  /^npm install -g @brokkai\/muse-acp(@latest)?$/,
  /^curl https:\/\/cursor\.com\/install -fsS \| bash$/,
  /^curl -fsSL https:\/\/cli\.kiro\.dev\/install \| bash$/,
  /^curl -fsSL https:\/\/fx\.sh\/setup\.sh \| bash$/,
  /^curl -fsSL https:\/\/x\.ai\/cli\/install\.sh \| bash$/,
  /^curl -fsSL https:\/\/dev\.meta\.ai\/install\.sh \| sh$/,
  /^curl -fsSL https:\/\/dev\.meta\.ai\/install\.sh \| sh && npm install -g @brokkai\/muse-acp(@latest)?$/,
  /^curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash$/,
];

/**
 * The Claude binaries a sign-in command may name by path (the server suggests
 * `'<path>' auth login` when `claude` isn't on PATH): Rig's own download, or a `claude` on PATH.
 * Not just any path ending in /claude, which could be anything.
 */
function knownClaudePaths(): string[] {
  const paths = runtime ? [runtime.claudePath] : [];
  for (const dir of (process.env.PATH ?? "").split(":"))
    if (dir.startsWith("/") && existsSync(join(dir, "claude"))) paths.push(join(dir, "claude"));
  return paths;
}

const isSetupCommand = (command: string) =>
  SETUP_COMMANDS.some((re) => re.test(command)) ||
  knownClaudePaths().some(
    (p) => command === `'${p}' auth login` || command === `'${p}' auth logout`,
  );

/** Opens Terminal running `command` in the user's login shell, via a .command file. */
async function runInTerminal(command: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const dir = join(dataDir, "setup");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "rig-setup.command");
  writeFileSync(
    file,
    `#!/bin/zsh -l
clear
echo "Rig setup: ${command.replace(/["$`\\]/g, "\\$&")}"
echo
${command}
echo
echo "Finished. Close this window and go back to Rig; it notices the change by itself."
`,
  );
  chmodSync(file, 0o755);
  const error = await shell.openPath(file);
  if (error) log(`Could not open Terminal: ${error}`);
  return !error;
}

const MOVE_PROMPT_OFF = join(dataDir, "no-move-prompt");

/** Offers to move a packaged app that runs from Downloads or a disk image. True when relaunching. */
async function offerMoveToApplications(): Promise<boolean> {
  if (isDev || process.platform !== "darwin" || app.isInApplicationsFolder()) return false;
  if (existsSync(MOVE_PROMPT_OFF)) return false;
  const { response, checkboxChecked } = await dialog.showMessageBox({
    type: "question",
    message: "Move Rig to your Applications folder?",
    detail:
      "Rig is running from outside Applications, for example straight from the disk image or Downloads. Moving it lets macOS remember your approvals and keeps Rig in one place.",
    buttons: ["Move to Applications", "Not Now"],
    defaultId: 0,
    cancelId: 1,
    checkboxLabel: "Don't ask again",
  });
  if (response !== 0) {
    if (checkboxChecked) writeFileSync(MOVE_PROMPT_OFF, "");
    return false;
  }
  try {
    // Quits and relaunches from /Applications on success.
    return app.moveToApplicationsFolder({
      conflictHandler: (conflict) => {
        if (conflict !== "existsAndRunning") return true;
        dialog.showErrorBox(
          "Rig",
          "Another copy of Rig is running from Applications. Quit it first.",
        );
        return false;
      },
    });
  } catch (err) {
    dialog.showErrorBox("Couldn't move Rig", (err as Error).message);
    return false;
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerRigProtocol();
  const startupUrl = process.argv.find((a) => typeof a === "string" && a.startsWith("rigcode://"));
  if (startupUrl) pendingClerkDeepLink = startupUrl;
  app.on("open-url", (e, url) => {
    e.preventDefault();
    applyClerkDeepLink(url);
  });
  app.on("second-instance", (_e, argv) => {
    const url = argv.find((a) => typeof a === "string" && a.startsWith("rigcode://"));
    if (url) applyClerkDeepLink(url);
    if (win?.isMinimized()) win.restore();
    win?.focus();
  });

  // The key Rig's own pages show the server (apps/server/src/local-key.ts); never to other pages.
  handleFromRig("rig:local-key", () => localKey);
  handleFromRig("rig:pick-folder", async () => {
    const opts = {
      title: "Choose a project folder",
      properties: ["openDirectory", "createDirectory"] as const,
    };
    const result = win
      ? await dialog.showOpenDialog(win, { ...opts, properties: [...opts.properties] })
      : await dialog.showOpenDialog({ ...opts, properties: [...opts.properties] });
    return result.canceled ? null : (result.filePaths[0] ?? null);
  });

  handleFromRig("rig:open-settings", async (_e, pane: unknown) => {
    const url = typeof pane === "string" ? SETTINGS_PANES[pane] : undefined;
    if (!url || process.platform !== "darwin") return false;
    await shell.openExternal(url);
    return true;
  });

  handleFromRig("rig:run-in-terminal", async (_e, command: unknown) => {
    if (typeof command !== "string" || !isSetupCommand(command)) return false;
    return runInTerminal(command);
  });

  // Only Rig's own data folder, never a path the page picks.
  handleFromRig("rig:reveal-data", () => shell.openPath(dataDir).then((err) => !err));
  // Voice input in the composer uses the system's own, free dictation: it types into the text
  // field the page just focused. Nothing is recorded or sent by Rig itself.
  handleFromRig("rig:dictate", () => startSystemDictation());
  handleFromRig("rig:location", () => locate());
  handleFromRig("rig:glass", (e, on: unknown, scheme: unknown) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (!w || writer.owns(w)) return false;
    // The system glass is drawn light or dark by macOS / Windows, so it must match Rig's theme,
    // not the system's: a dark Rig over light glass looks grey and washed out.
    nativeTheme.themeSource =
      on === true && (scheme === "dark" || scheme === "light") ? scheme : "system";
    return setGlass(w, on === true);
  });

  handleFromRig("rig:open-external", (_e, url: unknown) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return false;
    void shell.openExternal(url);
    return true;
  });

  handleFromRig("rig:pop-out", (_e, raw: unknown) => {
    const opts =
      raw && typeof raw === "object" ? (raw as { threadId?: unknown; groupId?: unknown }) : {};
    const threadId = typeof opts.threadId === "string" ? opts.threadId : undefined;
    const groupId = typeof opts.groupId === "string" ? opts.groupId : undefined;
    return openPopOutWindow({ threadId, groupId });
  });

  handleFromRig("rig:runtime-state", () => runtime?.state ?? { status: "ready" });
  handleFromRig("rig:runtime-retry", () => runtime?.ensure());

  handleFromRig("rig:update-state", () => ({ enabled: updater.enabled, state: updater.state }));
  handleFromRig("rig:update-check", () => updater.check());
  handleFromRig("rig:update-install", () => {
    // Mark quitting first so killing the server in before-quit doesn't open the crash dialog
    // (which can cover Restart/Quit if log detail is huge).
    if (!updater.installOnExit(true)) return false;
    quitting = true;
    app.quit();
    return true;
  });

  handleFromRig("rig:writer-status", () => writer.status());
  handleFromRig("rig:writer-update", (_e, raw: unknown) => {
    const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const next: Parameters<typeof writer.update>[0] = {};
    if (typeof r.enabled === "boolean") next.enabled = r.enabled;
    if (r.provider === null || typeof r.provider === "string")
      next.provider = r.provider as typeof next.provider;
    if (r.model === null || typeof r.model === "string") next.model = r.model as string | null;
    writer.update(next);
    return writer.status();
  });
  handleFromRig("rig:writer-permission", () => writer.askPermission());
  writer.watch(() => {
    for (const w of BrowserWindow.getAllWindows())
      if (!w.isDestroyed() && w.webContents.getURL().startsWith("http"))
        w.webContents.send("rig:writer", writer.status());
  });

  app.on("web-contents-created", (_e, contents) => {
    attachOauthGuards(contents);
  });

  app.whenReady().then(async () => {
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    log(`Rig desktop ${app.getVersion()} starting (${isDev ? "dev" : "packaged"})`);
    if (await offerMoveToApplications()) return;
    guardPermissions(session.fromPartition("persist:rig"));
    guardPermissions(session.defaultSession);
    updater.cleanup();
    createWindow();
    void runtime?.ensure();
    const env = isDev ? process.env : await loadShellEnv();
    // The server is told where the Claude binary is; check its hash before anything can run it.
    await runtime?.checked;
    await boot(env);
    updater.start();
    writer.start();
    // Cloud computer: leave a fresh snapshot behind before the computer sleeps or shuts down.
    const goingAway = () => {
      try {
        server?.postMessage({ type: "sleep" });
      } catch {}
    };
    powerMonitor.on("suspend", goingAway);
    powerMonitor.on("shutdown", goingAway);
    powerMonitor.on("lock-screen", goingAway);

    app.on("activate", () => {
      if (!win) {
        createWindow();
        void boot(env);
      }
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("will-quit", () => writer.stop());

  app.on("before-quit", () => {
    quitting = true;
    updater.stop();
    // A downloaded update goes in now, so the next launch is the new version.
    updater.installOnExit(false);
    writer.stop();
    server?.kill();
  });
}

/** Windows voice typing opens with Win+H; this presses it (fixed arguments, no user input). */
const WIN_VOICE_TYPING = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class K { [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra); }'; [K]::keybd_event(0x5B,0,0,[UIntPtr]::Zero); [K]::keybd_event(0x48,0,0,[UIntPtr]::Zero); [K]::keybd_event(0x48,0,2,[UIntPtr]::Zero); [K]::keybd_event(0x5B,0,2,[UIntPtr]::Zero)`;

/** macOS Dictation or Windows voice typing, into the focused field. False where there's neither. */
function startSystemDictation(): Promise<boolean> {
  if (process.platform === "darwin") {
    // The same action as Edit → Start Dictation.
    Menu.sendActionToFirstResponder("startDictation:");
    return Promise.resolve(true);
  }
  if (process.platform === "win32")
    return new Promise((resolve) =>
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", WIN_VOICE_TYPING],
        { windowsHide: true, timeout: 10_000 },
        (err) => resolve(!err),
      ),
    );
  return Promise.resolve(false);
}
