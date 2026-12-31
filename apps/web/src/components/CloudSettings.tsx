import type { CloudProject, CloudStatus, Project } from "@rigcode/contracts";
import { CloudIcon, Copy, ExternalLink, KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { request } from "../lib/connection";
import { set, useRig } from "../store";
import { confirmAction } from "./confirm";

const ago = (t: number | null) => {
  if (!t) return "never";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
};

const STATE: Record<string, string> = {
  Available: "Running",
  Shutdown: "Asleep",
  ShuttingDown: "Going to sleep",
  Starting: "Waking up",
  Provisioning: "Being created",
  Rebuilding: "Rebuilding",
  Creating: "Being created",
  Deleted: "Deleted on GitHub",
};

function copy(text: string) {
  void navigator.clipboard.writeText(text).then(() => toast.success("Copied"));
}

type Act = (key: string, fn: () => Promise<unknown>, done?: string) => Promise<void>;

/**
 * Settings → Cloud: one GitHub Codespace on the user's account that stands in for this computer,
 * with every project, while it's off. The phone switches to it and carries on with the same
 * threads; the agents are signed in there with this computer's logins; its work comes back.
 */
export function CloudSettings() {
  const status = useRig((s) => s.cloud);
  const projects = useRig((s) => s.projects);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      set({ cloud: await request<CloudStatus>({ type: "cloud.status" }) });
    } catch (e) {
      toast.error((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act: Act = async (key, fn, done) => {
    setBusy(key);
    try {
      await fn();
      if (done) toast.success(done);
      await load();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (!status)
    return (
      <div className="flex justify-center px-4 py-8">
        <Spinner className="size-4" />
      </div>
    );
  if (status.isCloud)
    return (
      <p className="px-4 py-4 text-[13px] text-muted-foreground">
        This Rig is the cloud computer. Manage it from Rig on your own computer.
      </p>
    );

  const withScope = status.accounts.filter((a) => a.codespaceScope);
  const c = status.computer;
  const byProject = new Map(status.projects.map((p) => [p.projectId, p]));
  const list = Object.values(projects).sort((a, b) => a.name.localeCompare(b.name));
  const asleep = c?.state === "Shutdown";

  const remove = async () => {
    const ok = await confirmAction({
      title: "Remove the cloud computer?",
      description:
        "Deletes its codespace and what Rig keeps for it in your rig-cloud repo (snapshots and sign-ins). Changes it made that you haven't brought back stay listed here. It won't be set up again by itself.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (ok) await act("remove", () => request({ type: "cloud.remove" }), "Removed");
  };

  return (
    <>
      <div className="px-4 py-3 text-[13px] text-muted-foreground">
        The cloud computer keeps your agents working while this computer is off. It's a GitHub
        Codespace on your own GitHub account with all your projects: your phone switches to it and
        carries on with the same threads, the agents are signed in with your logins from here, and
        what it does comes back. GitHub includes 120 core hours a month on personal accounts (60
        hours of this one), and Rig puts it to sleep when nothing is happening.
      </div>

      {!status.ghInstalled ? (
        <Notice>
          Install the GitHub CLI (gh) and sign in with <Code>gh auth login</Code> first.
        </Notice>
      ) : withScope.length === 0 ? (
        <Notice>
          <p>
            gh needs permission to create codespaces. Run this in a terminal, approve it in the
            browser, then check again:
          </p>
          <CopyLine text="gh auth refresh -h github.com -s codespace" />
          {status.accounts.length > 1 && (
            <p className="text-xs">
              That adds it to gh's active account. For another one, run{" "}
              <Code>gh auth switch --user NAME</Code> first.
            </p>
          )}
          <Button size="sm" variant="outline" onClick={() => void load()}>
            <RefreshCw /> Check again
          </Button>
        </Notice>
      ) : null}

      <div className="space-y-2 px-4 py-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <CloudIcon className="size-4 shrink-0 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-medium">Cloud computer</div>
            <div className="truncate text-xs text-muted-foreground">
              {status.progress ? (
                <span className="flex items-center gap-1.5">
                  <Spinner className="size-3" /> {status.progress}
                </span>
              ) : c ? (
                <>
                  {STATE[c.state ?? ""] ?? c.state ?? "Can't reach GitHub"} · {c.account}/rig-cloud
                </>
              ) : status.settings.autoSetup && !status.phonePaired ? (
                "Set up by itself once you pair a phone"
              ) : (
                "Not set up"
              )}
            </div>
          </div>
          {c ? (
            <div className="flex shrink-0 items-center gap-1">
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== null}
                onClick={() =>
                  void act("sync", () => request({ type: "cloud.sync" }), "Everything is uploaded")
                }
              >
                {busy === "sync" ? <Spinner /> : <RefreshCw />} Sync
              </Button>
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== null}
                onClick={() =>
                  void act("wake", () => request({ type: asleep ? "cloud.wake" : "cloud.stop" }))
                }
              >
                {asleep ? "Wake" : "Sleep"}
              </Button>
              {c.webUrl && (
                <Button size="icon-xs" variant="ghost" asChild aria-label="Open in the browser">
                  <a href={c.webUrl} target="_blank" rel="noreferrer">
                    <ExternalLink />
                  </a>
                </Button>
              )}
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label="Remove"
                disabled={busy !== null}
                onClick={() => void remove()}
              >
                <Trash2 />
              </Button>
            </div>
          ) : (
            !status.progress && (
              <Button
                size="xs"
                variant="outline"
                disabled={withScope.length === 0 || busy !== null}
                onClick={() => void act("setup", () => request({ type: "cloud.setup" }))}
              >
                Set up
              </Button>
            )
          )}
        </div>
        {status.error && !status.progress && (
          <p className="text-xs text-destructive">{status.error}</p>
        )}
        {c && (
          <div className="flex items-start gap-2 text-xs text-muted-foreground">
            <KeyRound className="mt-0.5 size-3.5 shrink-0" />
            <div className="min-w-0 space-y-1">
              <p>
                {c.signIns.length
                  ? `Signed in there: ${c.signIns.join(", ")}.`
                  : "No agent sign-ins carried over yet."}{" "}
                Logins travel encrypted; GitHub only sees ciphertext.
              </p>
              {c.signInProblems.map((p) => (
                <p key={p} className="text-amber-700 dark:text-amber-300/90">
                  {p}
                </p>
              ))}
              {c.signInProblems.length > 0 && (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={busy !== null}
                  onClick={() =>
                    void act(
                      "signins",
                      () => request({ type: "cloud.signIns" }),
                      "Carrying them over",
                    )
                  }
                >
                  Try the sign-ins again
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      {c &&
        list.map((p) => (
          <ProjectRow
            key={p.id}
            project={p}
            cloud={byProject.get(p.id) ?? null}
            busy={busy}
            act={act}
          />
        ))}

      <Row
        title="Set up by itself"
        detail="Once a phone is paired, Rig makes the cloud computer so the phone keeps working when this computer is off."
      >
        <Switch
          checked={status.settings.autoSetup}
          onCheckedChange={(on) =>
            void act("settings", () => request({ type: "cloud.settings", autoSetup: on }))
          }
        />
      </Row>
      <Row
        title="Go to sleep after"
        detail="With no agent working and no phone connected. Waking up takes about a minute."
      >
        <Select
          value={String(status.settings.idleMinutes)}
          onValueChange={(v) =>
            void act("settings", () => request({ type: "cloud.settings", idleMinutes: Number(v) }))
          }
        >
          <SelectTrigger size="sm" className="w-32">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {[5, 10, 15, 30, 60].map((m) => (
              <SelectItem key={m} value={String(m)}>
                {m} minutes
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Row>
      <Row
        title="Switch the phone by itself"
        detail="When this computer is offline, the phone moves to the cloud computer, and back once this computer is online again."
      >
        <Switch
          checked={status.settings.autoSwitch}
          onCheckedChange={(on) =>
            void act("settings", () => request({ type: "cloud.settings", autoSwitch: on }))
          }
        />
      </Row>
    </>
  );
}

function Row({
  title,
  detail,
  children,
}: {
  title: string;
  detail: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-[13px] font-medium">{title}</div>
        <div className="mt-0.5 text-xs text-muted-foreground">{detail}</div>
      </div>
      <div className="ml-auto shrink-0">{children}</div>
    </div>
  );
}

function ProjectRow({
  project,
  cloud,
  busy,
  act,
}: {
  project: Project;
  cloud: CloudProject | null;
  busy: string | null;
  act: Act;
}) {
  return (
    <div className="space-y-2 px-4 py-2.5 pl-11">
      <div className="flex items-baseline gap-2 text-xs">
        <span className="min-w-0 truncate text-[13px]">{project.name}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {cloud?.unavailable ? (
            <>Stays here: {cloud.unavailable}</>
          ) : cloud?.lastSyncError ? (
            <span className="text-destructive">{cloud.lastSyncError}</span>
          ) : (
            <>Snapshot {ago(cloud?.lastSyncAt ?? null)}</>
          )}
        </span>
      </div>
      {cloud?.pendingWork && (
        <PendingWork projectId={project.id} cloud={cloud} busy={busy} act={act} />
      )}
    </div>
  );
}

function PendingWork({
  projectId,
  cloud,
  busy,
  act,
}: {
  projectId: string;
  cloud: CloudProject;
  busy: string | null;
  act: Act;
}) {
  const work = cloud.pendingWork;
  if (!work) return null;
  const bring = (apply: boolean) =>
    act(`bring:${projectId}`, async () => {
      const r = await request<{ applied: boolean; conflicts: string[]; branch?: string }>({
        type: "cloud.bringBack",
        projectId,
        apply,
      });
      if (r.conflicts.length)
        toast.warning(
          `Brought back with conflicts in ${r.conflicts.join(", ")}. Resolve them in the Changes panel.`,
        );
      else
        toast.success(
          apply ? "The cloud's changes are in your files" : `Saved on the ${r.branch} branch`,
        );
    });
  return (
    <div className="space-y-2 rounded-lg border bg-background/60 p-3">
      <p className="text-[13px] font-medium">
        The cloud computer changed {work.files.length} file{work.files.length === 1 ? "" : "s"}{" "}
        {ago(work.at)}
      </p>
      <ul className="max-h-28 overflow-y-auto font-mono text-xs text-muted-foreground">
        {work.files.map((f) => (
          <li key={f} className="truncate">
            {f}
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        Its threads are already here. Bring the files into this project folder, or put them on a
        branch of their own to merge yourself.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy !== null} onClick={() => void bring(true)}>
          {busy === `bring:${projectId}` && <Spinner />}
          Bring into my files
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy !== null}
          onClick={() => void bring(false)}
        >
          Put on a branch
        </Button>
      </div>
    </div>
  );
}

function Notice({ children }: { children: React.ReactNode }) {
  return <div className="space-y-2 bg-amber-500/5 px-4 py-3 text-[13px]">{children}</div>;
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-foreground/8 px-1 py-0.5 font-mono text-xs">{children}</code>;
}

function CopyLine({ text, note }: { text: string; note?: string }) {
  return (
    <div className="flex items-center gap-2">
      <code className="min-w-0 flex-1 truncate rounded-md bg-foreground/6 px-2 py-1 font-mono text-xs text-foreground">
        {text}
      </code>
      {note && <span className="shrink-0 text-xs text-muted-foreground">{note}</span>}
      <Button size="icon-xs" variant="ghost" aria-label="Copy" onClick={() => copy(text)}>
        <Copy />
      </Button>
    </div>
  );
}
