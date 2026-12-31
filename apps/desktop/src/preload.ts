import { contextBridge, ipcRenderer } from "electron";

/** The only desktop capabilities exposed to the web UI. */
contextBridge.exposeInMainWorld("rigDesktop", {
  platform: process.platform,
  /** The key this window shows Rig's server on every request (null under `bun dev`). */
  localKey: (): Promise<string | null> => ipcRenderer.invoke("rig:local-key"),
  pickFolder: (): Promise<string | null> => ipcRenderer.invoke("rig:pick-folder"),
  openSettings: (pane: string): Promise<boolean> => ipcRenderer.invoke("rig:open-settings", pane),
  runInTerminal: (command: string): Promise<boolean> =>
    ipcRenderer.invoke("rig:run-in-terminal", command),
  revealData: (): Promise<boolean> => ipcRenderer.invoke("rig:reveal-data"),
  /** Starts the system's own dictation into the focused text field (macOS Dictation, Win+H). */
  dictate: (): Promise<boolean> => ipcRenderer.invoke("rig:dictate"),
  /** The Glass style: system glass behind this window (src/main.ts, rig:glass). */
  glass: (on: boolean, scheme?: "dark" | "light" | "system"): Promise<boolean> =>
    ipcRenderer.invoke("rig:glass", on, scheme),
  /** Where this computer is, from the system's location service (src/location.ts). */
  location: (): Promise<unknown> => ipcRenderer.invoke("rig:location"),
  /** Open https URLs in the system browser (Clerk Account Portal, docs, etc.). */
  openExternal: (url: string): Promise<boolean> => ipcRenderer.invoke("rig:open-external", url),
  /** Open a thread / group in a detached BrowserWindow (`?threadId=` / `?groupId=`). */
  popOut: (opts: {
    threadId?: string;
    groupId?: string;
  }): Promise<{ ok: boolean; reused?: boolean; error?: string }> =>
    ipcRenderer.invoke("rig:pop-out", opts),
  runtime: {
    state: (): Promise<unknown> => ipcRenderer.invoke("rig:runtime-state"),
    retry: (): Promise<void> => ipcRenderer.invoke("rig:runtime-retry"),
    onChange: (fn: (state: unknown) => void) => {
      const listener = (_e: unknown, state: unknown) => fn(state);
      ipcRenderer.on("rig:runtime", listener);
      return () => {
        ipcRenderer.removeListener("rig:runtime", listener);
      };
    },
  },
  /** Writing help in other apps' text fields (src/writer.ts). */
  writer: {
    status: (): Promise<unknown> => ipcRenderer.invoke("rig:writer-status"),
    update: (next: unknown): Promise<unknown> => ipcRenderer.invoke("rig:writer-update", next),
    permission: (): Promise<void> => ipcRenderer.invoke("rig:writer-permission"),
    onChange: (fn: (status: unknown) => void) => {
      const listener = (_e: unknown, status: unknown) => fn(status);
      ipcRenderer.on("rig:writer", listener);
      return () => {
        ipcRenderer.removeListener("rig:writer", listener);
      };
    },
  },
  updates: {
    state: (): Promise<unknown> => ipcRenderer.invoke("rig:update-state"),
    check: (): Promise<unknown> => ipcRenderer.invoke("rig:update-check"),
    install: (): Promise<boolean> => ipcRenderer.invoke("rig:update-install"),
    onChange: (fn: (state: unknown) => void) => {
      const listener = (_e: unknown, state: unknown) => fn(state);
      ipcRenderer.on("rig:update", listener);
      return () => {
        ipcRenderer.removeListener("rig:update", listener);
      };
    },
  },
});
