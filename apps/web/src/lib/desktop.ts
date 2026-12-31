import type { WriterSettings } from "@rigcode/contracts";

/** Mirrors UpdateState in apps/desktop/src/updater.ts. */
export type UpdateState =
  | { status: "idle" | "checking" | "current" }
  | { status: "downloading"; version: string; received: number; total: number }
  | { status: "ready"; version: string; notes?: string }
  | { status: "unsupported"; version: string; reason: string; url: string }
  | { status: "error"; message: string };

/** Mirrors RuntimeState in apps/desktop/src/runtime.ts: the Claude binary Rig downloads on first launch. */
export type RuntimeState =
  | { status: "ready" }
  | { status: "downloading"; received: number; total: number }
  | { status: "installing" }
  | { status: "error"; message: string };

/** Mirrors WriterStatus in apps/desktop/src/writer.ts. */
export type WriterStatus = {
  settings: WriterSettings;
  supported: boolean;
  trusted: boolean;
  running: boolean;
  shortcut: string;
  error: string | null;
};

/** Present only when running inside the Rig desktop app (see apps/desktop/src/preload.ts). */
type RigDesktop = {
  platform: string;
  /** The server's key for this computer's own windows; missing before 1.5, null under `bun dev`. */
  localKey?: () => Promise<string | null>;
  pickFolder: () => Promise<string | null>;
  /** Opens a System Settings pane: "files-and-folders", "full-disk-access" or "security". */
  openSettings?: (pane: SettingsPane) => Promise<boolean>;
  /** Opens Terminal running one of Rig's own install or sign-in commands. */
  runInTerminal?: (command: string) => Promise<boolean>;
  /** macOS Dictation / Windows voice typing into the focused field; missing before 0.6.91. */
  dictate?: () => Promise<boolean>;
  /** Turns the window's system glass (macOS vibrancy, Windows 11 acrylic) on or off; true if on. */
  /** `scheme`: the theme Rig chose, so the system glass is drawn to match it. */
  glass?: (on: boolean, scheme?: "dark" | "light" | "system") => Promise<boolean>;
  /** Where this computer is, from the system's location service. Older desktop apps lack it. */
  location?: () => Promise<
    { lat: number; lon: number; accuracy: number } | { error: string; message: string }
  >;
  /** Opens Rig's data folder in Finder; missing before 0.6.2. */
  revealData?: () => Promise<boolean>;
  /** Open https URLs in the system browser (Clerk sign-in); missing before 0.6.50. */
  openExternal?: (url: string) => Promise<boolean>;
  /** Open a thread / group in a detached BrowserWindow; missing before Wave 4 pop-out. */
  popOut?: (opts: {
    threadId?: string;
    groupId?: string;
  }) => Promise<{ ok: boolean; reused?: boolean; error?: string }>;
  /** First launch download of the Claude binary; missing in builds older than 0.5.6. */
  runtime?: {
    state: () => Promise<RuntimeState>;
    retry: () => Promise<void>;
    onChange: (fn: (state: RuntimeState) => void) => () => void;
  };
  /** Writing help in other apps' text fields; missing before 0.6.88. */
  writer?: {
    status: () => Promise<WriterStatus>;
    update: (next: Partial<WriterSettings>) => Promise<WriterStatus>;
    permission: () => Promise<void>;
    onChange: (fn: (status: WriterStatus) => void) => () => void;
  };
  /** Self-updater; missing in builds older than 0.5.1. */
  updates?: {
    state: () => Promise<{ enabled: boolean; state: UpdateState }>;
    check: () => Promise<UpdateState>;
    install: () => Promise<boolean>;
    onChange: (fn: (state: UpdateState) => void) => () => void;
  };
};

export type SettingsPane = "files-and-folders" | "full-disk-access" | "security";

export const desktop: RigDesktop | undefined = (window as unknown as { rigDesktop?: RigDesktop })
  .rigDesktop;
