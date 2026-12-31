/**
 * Writing help: a small Rig button floats by the text cursor in any app's text field. Clicking it
 * (or ⌃⌥Space / Ctrl+Alt+Space) reads the text around the field, has one of the user's agents
 * write what goes there (apps/server/src/writer.ts), and pastes it in.
 *
 * A native helper does the reading and typing: native/writer-mac.swift (macOS Accessibility) and
 * native/writer-win.ps1 (Windows UI Automation). It talks JSON lines on stdin/stdout.
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { WriterIpc, WriterRequest, WriterSettings } from "@rigcode/contracts";
import {
  app,
  BrowserWindow,
  clipboard,
  globalShortcut,
  type Rectangle,
  screen,
  shell,
  systemPreferences,
} from "electron";

type Rect = { x: number; y: number; w: number; h: number };
type HelperEvent =
  | { ev: "trusted"; value: boolean }
  | {
      ev: "focus";
      /** A text field, or text selected (in a field or anywhere). Older helpers: a field. */
      kind?: "field" | "selection";
      editable?: boolean;
      rect: Rect;
      app: string;
      pid: number;
    }
  | { ev: "blur" }
  | Reply;
type Reply = { id: number; error?: string; ok?: boolean; [k: string]: unknown };

export type WriterStatus = {
  settings: WriterSettings;
  supported: boolean;
  /** macOS: Rig has the Accessibility permission. */
  trusted: boolean;
  running: boolean;
  shortcut: string;
  error: string | null;
};

const SHORTCUT = "Control+Alt+Space";
const SIZE = 30;
const DEFAULTS: WriterSettings = { enabled: false, provider: null, model: null };

/** The floating button: Rig's logo with a sparkle; writing (click to stop), or a short error. */
const OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:transparent;overflow:hidden;font:12px -apple-system,system-ui,"Segoe UI",sans-serif;user-select:none}
#b{position:absolute;right:0;top:0;width:${SIZE}px;height:${SIZE}px;border:0;padding:0;background:none;cursor:pointer}
#l{position:absolute;left:1px;bottom:1px;width:${SIZE - 6}px;height:${SIZE - 6}px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));transition:transform .12s}
#b:hover #l{transform:scale(1.06)}
#k{position:absolute;right:0;top:0;width:14px;height:14px}
#s{display:none;position:absolute;right:1px;top:1px;width:8px;height:8px;border:2px solid rgba(0,113,227,.35);border-top-color:#0071e3;border-radius:50%;background:#fff;animation:r .7s linear infinite}
@keyframes r{to{transform:rotate(360deg)}}
.busy #k{display:none}.busy #s{display:block}
#m{display:none;position:absolute;right:${SIZE + 3}px;top:3px;width:236px;box-sizing:border-box;height:24px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:4px 8px;border-radius:7px;background:#7f1d1d;color:#fff;line-height:16px}
.err #m{display:block}
</style></head><body><button id="b" title="Write it with Rig (⌃⌥Space)">
<svg id="l" viewBox="0 0 1024 1024"><defs><linearGradient id="g" gradientUnits="userSpaceOnUse" x1="724" y1="300" x2="300" y2="724"><stop offset=".5" stop-color="#0071e3"/><stop offset=".5" stop-color="#fff"/></linearGradient></defs><rect width="1024" height="1024" rx="228" fill="#000"/><rect x="12" y="12" width="1000" height="1000" rx="218" fill="none" stroke="#3f3f46" stroke-width="24"/><path fill="url(#g)" fill-rule="evenodd" d="M300 300H724V724H300Z M456 384H580V472H456Z M456 724V590L590 724Z M724 520L640 590L724 660Z"/></svg>
<svg id="k" viewBox="0 0 24 24"><path d="M12 1.5l2.6 7.2 7.4 2.8-7.4 2.8L12 21.5l-2.6-7.2L2 11.5l7.4-2.8z" fill="#0071e3" stroke="#fff" stroke-width="2.2" stroke-linejoin="round"/></svg>
<div id="s"></div></button><div id="m"></div>
<script>
let n=0;document.getElementById("b").addEventListener("mousedown",e=>{e.preventDefault();document.title="c"+(++n)});
window.setState=(s,msg)=>{document.body.className=s;const m=document.getElementById("m");m.textContent=msg||"";m.title=msg||"";document.getElementById("b").title=s==="busy"?"Writing… click to stop":"Write it with Rig (⌃⌥Space)"};
</script></body></html>`;

/**
 * A JS string literal that's safe inside an inline <script>: `</script>` or `<!--` in the text
 * can't end the script early, and U+2028/U+2029 can't break the line.
 */
export function inlineScriptString(text: string) {
  return JSON.stringify(text)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/** More than a few lines of notes: a document or a reply with quoted text, kept as it is. */
export function isDocument(value: string) {
  return value.length > 400 || value.split("\n").filter((l) => l.trim()).length > 4;
}

export class WritingHelp {
  private settings: WriterSettings;
  private helper: ChildProcess | null = null;
  private overlay: BrowserWindow | null = null;
  private trusted = process.platform === "win32";
  private focus: Extract<HelperEvent, { ev: "focus" }> | null = null;
  private pending = new Map<number, (r: Reply) => void>();
  private serverPending = new Map<
    number,
    (r: Extract<WriterIpc, { type: "writer.result" }>) => void
  >();
  private nextId = 1;
  private busy: number | null = null;
  private error: string | null = null;
  private errorTimer: NodeJS.Timeout | null = null;
  private onChange: () => void = () => {};
  private selectTimer: NodeJS.Timeout | null = null;
  /** The reply to text selected outside a field, shown to copy. */
  private card: BrowserWindow | null = null;
  private cardPid = 0;

  constructor(
    private dataDir: string,
    /** Sends to Rig's server process; false when it isn't running. */
    private toServer: (msg: WriterIpc) => boolean,
    /** Steps and errors, never the text read or written. */
    private log: (line: string) => void = () => {},
  ) {
    this.settings = this.load();
  }

  owns(w: BrowserWindow) {
    return w === this.overlay || w === this.card;
  }

  static supported() {
    return process.platform === "darwin" || process.platform === "win32";
  }

  private file() {
    return join(this.dataDir, "writer.json");
  }
  private load(): WriterSettings {
    try {
      return { ...DEFAULTS, ...JSON.parse(readFileSync(this.file(), "utf8")) };
    } catch {
      return { ...DEFAULTS };
    }
  }

  status(): WriterStatus {
    return {
      settings: this.settings,
      supported: WritingHelp.supported(),
      trusted: this.trusted,
      running: !!this.helper,
      shortcut: process.platform === "darwin" ? "⌃⌥Space" : "Ctrl+Alt+Space",
      error: this.error,
    };
  }

  watch(fn: () => void) {
    this.onChange = fn;
  }

  update(next: Partial<WriterSettings>) {
    const turningOn = next.enabled && !this.settings.enabled;
    this.settings = { ...this.settings, ...next };
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.file(), `${JSON.stringify(this.settings, null, 2)}\n`);
    if (this.settings.enabled) {
      this.start();
      if (turningOn && !this.trusted) this.askPermission();
    } else this.stop();
    this.onChange();
  }

  /** macOS: shows the system prompt and the Accessibility settings page. */
  askPermission() {
    // Asked by Rig itself, so macOS lists Rig (the helper it starts gets the same permission).
    if (process.platform === "darwin") systemPreferences.isTrustedAccessibilityClient(true);
    this.send({ cmd: "prompt" });
    if (process.platform === "darwin")
      void shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }

  /** The server's answer to a writer.write (wired to the server process's messages). */
  onServerMessage(msg: unknown) {
    const m = msg as WriterIpc;
    if (m?.type !== "writer.result") return;
    this.serverPending.get(m.id)?.(m);
    this.serverPending.delete(m.id);
  }

  start() {
    if (!this.settings.enabled || !WritingHelp.supported() || this.helper) return;
    let child: ChildProcess;
    try {
      child = this.spawnHelper();
    } catch (e) {
      this.setError(`Writing help couldn't start: ${(e as Error).message}`);
      return;
    }
    this.helper = child;
    if (!child.stdout) return;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let ev: HelperEvent;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }
      this.onHelper(ev);
    });
    child.stderr?.on("data", (d: Buffer) =>
      this.log(`helper: ${d.toString().trim().slice(0, 300)}`),
    );
    child.on("exit", () => {
      if (this.helper !== child) return;
      this.helper = null;
      this.hide();
      for (const done of this.pending.values()) done({ id: 0, error: "The helper stopped" });
      this.pending.clear();
      // It crashed: try again shortly, while still turned on.
      if (this.settings.enabled) setTimeout(() => this.start(), 5000).unref();
      this.onChange();
    });
    if (!globalShortcut.isRegistered(SHORTCUT))
      globalShortcut.register(SHORTCUT, () => this.click());
    this.onChange();
  }

  stop() {
    const h = this.helper;
    this.helper = null;
    h?.kill();
    if (globalShortcut.isRegistered(SHORTCUT)) globalShortcut.unregister(SHORTCUT);
    this.overlay?.destroy();
    this.overlay = null;
    this.closeCard();
    this.focus = null;
  }

  private spawnHelper(): ChildProcess {
    const base = app.getAppPath();
    if (process.platform === "win32") {
      const script = join(base, "native", "writer-win.ps1");
      return spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-STA",
          "-File",
          script,
          "-RigPid",
          String(process.pid),
        ],
        { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
      );
    }
    let bin = join(base, "native", "writer-mac");
    if (!app.isPackaged) {
      // Running from source: build the helper on first use (needs Xcode's command line tools).
      const src = join(base, "native", "writer-mac.swift");
      bin = join(base, ".cache", "writer-mac");
      if (!existsSync(bin) || statSync(bin).mtimeMs < statSync(src).mtimeMs) {
        mkdirSync(join(base, ".cache"), { recursive: true });
        execFileSync("swiftc", ["-O", src, "-o", bin]);
      }
    }
    return spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
  }

  private send(msg: Record<string, unknown>) {
    this.helper?.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  private ask(cmd: string, extra: Record<string, unknown> = {}, timeout = 8000) {
    const id = this.nextId++;
    return new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ id, error: "The app didn't answer" });
      }, timeout);
      this.pending.set(id, (r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.send({ cmd, id, ...extra });
    });
  }

  private onHelper(ev: HelperEvent) {
    if ("id" in ev) {
      const r = ev as Reply;
      this.pending.get(r.id)?.(r);
      this.pending.delete(r.id);
      return;
    }
    if (ev.ev === "trusted") {
      if (ev.value !== this.trusted) {
        this.trusted = ev.value;
        this.onChange();
      }
    } else if (ev.ev === "focus") {
      if (this.selectTimer) clearTimeout(this.selectTimer);
      this.selectTimer = null;
      if (this.card && ev.pid !== this.cardPid) this.closeCard();
      if (ev.kind === "selection") {
        // Wait for the selection to settle, so the button doesn't chase a drag.
        this.selectTimer = setTimeout(() => {
          this.focus = ev;
          this.place();
        }, 350);
        return;
      }
      this.focus = ev;
      this.place();
    } else if (ev.ev === "blur") {
      if (this.selectTimer) clearTimeout(this.selectTimer);
      this.selectTimer = null;
      this.focus = null;
      if (this.busy === null && !this.error) this.hide();
    }
  }

  // ---------- The button ----------

  private ensureOverlay(): BrowserWindow {
    if (this.overlay && !this.overlay.isDestroyed()) return this.overlay;
    const w = new BrowserWindow({
      width: SIZE,
      height: SIZE,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      ...(process.platform === "darwin" ? { type: "panel" } : { type: "toolbar" }),
      webPreferences: { sandbox: true, contextIsolation: true, javascript: true },
    });
    w.setAlwaysOnTop(true, "screen-saver");
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // The page says it was clicked by changing its title (it has no bridge to Rig).
    w.webContents.on("page-title-updated", (e, title) => {
      e.preventDefault();
      if (/^c\d+$/.test(title)) void this.click();
    });
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(OVERLAY_HTML)}`);
    this.overlay = w;
    return w;
  }

  private toDip(r: Rect): Rectangle {
    const rect = { x: r.x, y: r.y, width: r.w, height: r.h };
    return process.platform === "win32" ? screen.screenToDipRect(null, rect) : rect;
  }

  /**
   * Just above the field's top right corner, outside it, so it never covers what you're typing or
   * reading. It only follows the field, not the text cursor or a selection, so it stays still.
   * Where there's no room above (a field at the top of the screen): right of the field, else
   * inside its top right corner.
   */
  private place() {
    const f = this.focus;
    if (!f) return;
    const field = this.toDip(f.rect);
    const gap = 4;
    const area = screen.getDisplayMatching(field).workArea;
    let bx = field.x + field.width - SIZE;
    let by = field.y - SIZE - gap;
    if (by < area.y) {
      bx = field.x + field.width + gap;
      by = field.y;
      if (bx + SIZE > area.x + area.width) {
        bx = field.x + field.width - SIZE - gap;
        by = field.y + gap;
      }
    }
    bx = Math.max(area.x, Math.min(bx, area.x + area.width - SIZE));
    by = Math.max(area.y, Math.min(by, area.y + area.height - SIZE));
    // An error message opens to the left of the button.
    const width = this.error ? 280 : SIZE;
    const w = this.ensureOverlay();
    const bounds = { x: Math.round(bx - (width - SIZE)), y: Math.round(by), width, height: SIZE };
    const now = w.getBounds();
    if (now.x !== bounds.x || now.y !== bounds.y || now.width !== bounds.width) w.setBounds(bounds);
    if (!w.isVisible()) w.showInactive();
  }

  private hide() {
    if (this.overlay && !this.overlay.isDestroyed() && this.overlay.isVisible())
      this.overlay.hide();
  }

  private state(s: "" | "busy" | "err", msg = "") {
    const w = this.overlay;
    if (!w || w.isDestroyed()) return;
    void w.webContents
      .executeJavaScript(`setState(${JSON.stringify(s)}, ${JSON.stringify(msg)})`)
      .catch(() => {});
  }

  private setError(msg: string | null) {
    this.error = msg;
    if (this.errorTimer) clearTimeout(this.errorTimer);
    this.state(msg ? "err" : "", msg ?? "");
    this.place();
    if (msg)
      this.errorTimer = setTimeout(() => {
        this.error = null;
        this.state("");
        if (this.focus) this.place();
        else this.hide();
      }, 5000);
    this.onChange();
  }

  // ---------- The reply card (text selected outside a field) ----------

  private showCard(text: string, anchor: NonNullable<WritingHelp["focus"]>) {
    this.closeCard();
    const width = 380;
    const height = Math.min(300, 76 + Math.ceil(text.length / 52) * 19);
    const at = this.toDip(anchor.rect);
    const area = screen.getDisplayMatching(at).workArea;
    // Under the selection, or above it when there's no room.
    let y = at.y + at.height + 8;
    if (y + height > area.y + area.height) y = Math.max(area.y, at.y - height - 8);
    const x = Math.max(area.x, Math.min(at.x, area.x + area.width - width));
    const w = new BrowserWindow({
      x: Math.round(x),
      y: Math.round(y),
      width,
      height,
      show: false,
      frame: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      backgroundColor: "#18181b",
      ...(process.platform === "darwin" ? { type: "panel" } : { type: "toolbar" }),
      webPreferences: { sandbox: true, contextIsolation: true },
    });
    w.setAlwaysOnTop(true, "screen-saver");
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    // The page asks for Copy or Close by changing its title (it has no bridge to Rig).
    w.webContents.on("page-title-updated", (e, title) => {
      e.preventDefault();
      if (title.startsWith("copy")) {
        clipboard.writeText(text);
        setTimeout(() => this.closeCard(), 700);
      } else if (title.startsWith("close")) this.closeCard();
    });
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e) => e.preventDefault());
    w.on("blur", () => this.closeCard());
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;height:100%;background:#18181b;color:#f4f4f5;font:13px/19px -apple-system,system-ui,"Segoe UI",sans-serif}
body{display:flex;flex-direction:column;border:1px solid #3f3f46;border-radius:10px;box-sizing:border-box;overflow:hidden}
#t{flex:1;overflow-y:auto;padding:10px 12px;white-space:pre-wrap;user-select:text}
#a{display:flex;gap:6px;justify-content:flex-end;padding:8px;border-top:1px solid #27272a}
button{font:inherit;border-radius:6px;border:1px solid #3f3f46;background:#27272a;color:#fff;padding:3px 10px;cursor:pointer}
#c{background:#fff;color:#18181b;border-color:#fff}
</style></head><body><div id="t"></div><div id="a"><button id="x">Close</button><button id="c">Copy</button></div>
<script>
let n=0;document.getElementById("t").textContent=${inlineScriptString(text)};
document.getElementById("c").onclick=()=>{document.getElementById("c").textContent="Copied";document.title="copy"+(++n)};
document.getElementById("x").onclick=()=>{document.title="close"+(++n)};
addEventListener("keydown",e=>{if(e.key==="Escape")document.title="close"+(++n)});
</script></body></html>`;
    void w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    w.once("ready-to-show", () => w.show());
    this.card = w;
    this.cardPid = anchor.pid;
  }

  private closeCard() {
    const c = this.card;
    this.card = null;
    if (c && !c.isDestroyed()) c.destroy();
  }

  // ---------- Writing ----------

  async click() {
    this.log(
      `click (busy ${this.busy !== null}, helper ${!!this.helper}, trusted ${this.trusted})`,
    );
    if (this.busy !== null) {
      this.toServer({ type: "writer.cancel", id: this.busy });
      return;
    }
    if (!this.helper || !this.trusted) {
      if (!this.trusted) this.askPermission();
      return;
    }
    if (!this.focus) return this.log("click with no text field");
    const onPage = this.focus.kind === "selection" && this.focus.editable === false;
    const anchor = this.focus;
    const id = this.nextId++;
    this.log(`writing in ${this.focus.app}`);
    this.busy = id;
    this.error = null;
    this.state("busy");
    try {
      const ctx = await this.ask("context");
      if (ctx.error) throw new Error(String(ctx.error));
      this.log(
        `read ${String(ctx.before ?? "").length} chars before, ${String(ctx.value ?? "").length} in the field`,
      );
      const s = (k: string) => (typeof ctx[k] === "string" ? (ctx[k] as string) : "");
      const request: WriterRequest = {
        provider: this.settings.provider,
        model: this.settings.model,
        app: s("app").slice(0, 200),
        window: s("window").slice(0, 1000),
        url: s("url").slice(0, 4000),
        label: s("label").slice(0, 1000),
        placeholder: s("placeholder").slice(0, 1000),
        value: s("value").slice(0, 50_000),
        selection: s("selection").slice(0, 50_000),
        inField: !onPage,
        before: s("before").slice(-50_000),
        after: s("after").slice(0, 10_000),
      };
      // Some apps report their placeholder as the value.
      if (request.value && request.value === request.placeholder) request.value = "";
      // A long field is a document, or a reply with the quoted email under it (Mail, Notes,
      // TextEdit): it's context, not notes to rewrite, and the new text goes in at the cursor.
      const doc = !request.selection.trim() && isDocument(request.value);
      if (doc) {
        const at =
          typeof ctx.cursor === "number" && ctx.cursor >= 0 ? ctx.cursor : request.value.length;
        const v = request.value;
        request.before = `${request.before}\n${v.slice(0, at)}`.slice(-50_000);
        request.after = `${v.slice(at)}\n${request.after}`.slice(0, 10_000);
        request.value = "";
      }
      const result = await new Promise<Extract<WriterIpc, { type: "writer.result" }>>((resolve) => {
        this.serverPending.set(id, resolve);
        if (!this.toServer({ type: "writer.write", id, request })) {
          this.serverPending.delete(id);
          resolve({ type: "writer.result", id, error: "Rig's server isn't running" });
        }
      });
      if (result.error) throw new Error(result.error);
      this.log(`${result.provider} wrote ${result.text?.length ?? 0} chars`);
      if (onPage) {
        this.showCard(result.text ?? "", anchor);
      } else {
        // A selection is replaced by the paste itself; notes in the field are replaced whole.
        const replace = !doc && !request.selection.trim() && request.value.trim() !== "";
        const done = await this.ask("insert", { text: result.text ?? "", replace }, 10_000);
        if (done.error) throw new Error(String(done.error));
      }
      this.busy = null;
      this.state("");
      if (!this.focus) this.hide();
    } catch (e) {
      this.busy = null;
      const msg = (e as Error).message;
      this.log(`failed: ${msg}`);
      if (msg === "Stopped") {
        this.state("");
        if (!this.focus) this.hide();
      } else this.setError(msg);
    }
  }
}
