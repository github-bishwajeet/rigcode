import { confirmAction } from "../components/confirm";
import { useRig } from "../store";
import { desktop } from "./desktop";

/**
 * Restarts Rig to install a downloaded update. Restarting stops the server, and with it every
 * running reply and background task, so when anything is running it asks first and lists it.
 * Returns whether the restart started.
 */
export async function restartToUpdate(version?: string): Promise<boolean> {
  const threads = Object.values(useRig.getState().threads).filter(
    (t) => !t.archivedAt && (t.status === "running" || (t.background ?? 0) > 0),
  );
  if (threads.length) {
    const replies = threads.filter((t) => t.status === "running").length;
    const background = threads.filter((t) => t.status !== "running").length;
    const parts = [
      replies && `${replies} running ${replies === 1 ? "reply" : "replies"}`,
      background && `background work in ${background} ${background === 1 ? "thread" : "threads"}`,
    ].filter(Boolean);
    const ok = await confirmAction({
      title: version ? `Restart to update to Rig ${version}?` : "Restart to update?",
      description: `${parts.join(" and ")} will be stopped. Nothing is lost: after the restart, send a message in the thread to carry on.`,
      items: threads
        .map((t) => (t.status === "running" ? t.title : `${t.title} (background)`))
        .slice(0, 8),
      confirmLabel: "Restart and update",
    });
    if (!ok) return false;
  }
  return (await desktop?.updates?.install()) ?? false;
}
