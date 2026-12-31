/**
 * Messages to and from the desktop app that started this server. The desktop app runs the server
 * as an Electron utility process (apps/desktop/src/main.ts), which talks over `process.parentPort`;
 * a plain `child_process.fork` (tests, older setups) uses `process.send`. Anywhere else, such as
 * `bun dev` or a cloud computer, there is no parent and these do nothing.
 */
type ParentPort = {
  postMessage(message: unknown): void;
  on(event: "message", listener: (e: { data: unknown }) => void): void;
};

const port = (process as { parentPort?: ParentPort }).parentPort;

export function sendToParent(message: unknown): boolean {
  if (port) {
    port.postMessage(message);
    return true;
  }
  return process.send?.(message) ?? false;
}

export function onParentMessage(listener: (message: unknown) => void): void {
  if (port) port.on("message", (e) => listener(e.data));
  else process.on("message", listener);
}

/** Whether a desktop app (or a forking test) started this server and listens for its messages. */
export const hasParent = (): boolean => !!port || !!process.send;
