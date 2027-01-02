import type { AppCatalogEntry, AppsState } from "@rigcode/contracts";
import { ArrowLeftIcon, CheckIcon, ExternalLinkIcon, SearchIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { remote, request } from "../../lib/connection";
import { desktop } from "../../lib/desktop";
import { set } from "../../store";
import { confirmAction } from "../confirm";
import { AppFields } from "./AppFields";
import { AppMark } from "./AppMark";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function openIntegrationsSettings() {
  try {
    localStorage.setItem("rig.settings.tab", "integrations");
  } catch {}
  set({ view: "settings" });
}

/** Every app Rig can put in the rail: add one, connect it, or take it off again. */
export function AppStore({
  state,
  open,
  onOpenChange,
  onChange,
}: {
  state: AppsState | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (state: AppsState) => void;
}) {
  const [picked, setPicked] = useState<AppCatalogEntry["id"] | null>(null);
  const [query, setQuery] = useState("");
  const app = state?.apps.find((a) => a.id === picked) ?? null;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (state?.apps ?? []).filter(
      (a) => !q || `${a.label} ${a.description} ${a.category}`.toLowerCase().includes(q),
    );
  }, [state, query]);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) setPicked(null);
      }}
    >
      <DialogContent className="flex h-[min(38rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="gap-1 border-b px-5 pt-4 pb-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-base">
            {app && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Back"
                onClick={() => setPicked(null)}
              >
                <ArrowLeftIcon />
              </Button>
            )}
            {app ? app.label : "Apps"}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {app
              ? app.description
              : "Add the apps you work with. They show up next to your threads, and the agent can take things from them."}
          </DialogDescription>
        </DialogHeader>
        {app ? (
          <AppDetail app={app} onChange={onChange} onDone={() => setPicked(null)} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="relative mb-3">
              <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search apps"
                aria-label="Search apps"
                className="h-8 w-full rounded-md border bg-background pr-2 pl-8 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
              />
            </div>
            {!state ? (
              <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                <Spinner className="size-3.5" /> Loading…
              </div>
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2">
                {shown.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      onClick={() => setPicked(a.id)}
                      className="flex h-full w-full items-start gap-3 rounded-xl border bg-card/50 p-3 text-left transition-colors hover:bg-muted/60"
                    >
                      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted">
                        <AppMark id={a.id} className="size-5" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="text-sm font-medium">{a.label}</span>
                          <span className="text-2xs text-muted-foreground">{a.category}</span>
                          {a.added && (
                            <span className="ml-auto flex items-center gap-0.5 text-2xs font-medium text-emerald-600 dark:text-emerald-400">
                              <CheckIcon className="size-3" /> Added
                            </span>
                          )}
                        </span>
                        <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                          {a.description}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function AppDetail({
  app,
  onChange,
  onDone,
}: {
  app: AppCatalogEntry;
  onChange: (state: AppsState) => void;
  onDone: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [waiting, setWaiting] = useState(false);

  const add = async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await request<AppsState>({
        type: "apps.add",
        app: app.id,
        ...(app.auth === "token" ? { fields: values } : {}),
      });
      onChange(next);
      toast.success(`${app.label} added`);
      const entry = next.apps.find((a) => a.id === app.id);
      if (app.auth === "builtin" && !entry?.connected && app.id !== "github") {
        openIntegrationsSettings();
        toast.message(`Connect ${app.label} in Integrations to see your data.`);
      }
      onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const signIn = async () => {
    setBusy(true);
    setError(null);
    try {
      const { url } = await request<{ url: string }>({ type: "apps.signIn", app: app.id });
      if (!(await desktop?.openExternal?.(url))) window.open(url, "_blank", "noopener,noreferrer");
      setWaiting(true);
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const ok = await confirmAction({
      title: `Remove ${app.label}?`,
      description:
        app.auth === "builtin"
          ? "It leaves the rail. Its sign-in in Settings → Integrations stays."
          : "It leaves the rail, and Rig forgets the sign-in it saved for it.",
      confirmLabel: "Remove",
      destructive: true,
    });
    if (!ok) return;
    try {
      onChange(await request<AppsState>({ type: "apps.remove", app: app.id }));
      onDone();
    } catch (e) {
      toast.error(errText(e));
    }
  };

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
      <div className="flex items-center gap-3">
        <span className="flex size-11 items-center justify-center rounded-xl bg-muted">
          <AppMark id={app.id} className="size-6" />
        </span>
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium">{app.label}</p>
          <p className="text-xs text-muted-foreground">
            {app.added
              ? app.account
                ? `Added · signed in as ${app.account}`
                : app.connected
                  ? "Added · connected"
                  : "Added · not connected yet"
              : app.category}
          </p>
        </div>
        {app.added && (
          <Button size="sm" variant="destructive" onClick={() => void remove()}>
            Remove
          </Button>
        )}
      </div>

      {!!app.views.filter((v) => !v.nested).length && (
        <div className="text-xs text-muted-foreground">
          <p className="mb-1 font-medium text-foreground">What you get</p>
          <p>
            {app.views
              .filter((v) => !v.nested)
              .map((v) => v.label)
              .join(" · ")}
          </p>
        </div>
      )}

      {app.auth === "token" && (!app.added || !app.connected) && (
        <div className="space-y-3 rounded-xl border p-4">
          <AppFields fields={app.fields} values={values} onChange={setValues} onSubmit={add} />
          {app.helpUrl && (
            <a
              href={app.helpUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
            >
              Get a token <ExternalLinkIcon className="size-3" />
            </a>
          )}
          <p className="text-2xs text-muted-foreground">
            Saved on this computer only, and sent only to {app.label}.
          </p>
        </div>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {waiting && !app.connected && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" /> Finish signing in in your browser…
        </p>
      )}

      {!app.added && (
        <div className="flex justify-end">
          {app.auth === "oauth" && remote() ? (
            // Google comes back to the computer running Rig, not to this device.
            <p className="text-xs text-muted-foreground">
              Sign in to {app.label} on the computer running Rig. It shows up here after that.
            </p>
          ) : app.auth === "oauth" ? (
            <Button disabled={busy || waiting} onClick={() => void signIn()}>
              {busy && <Spinner />}
              Sign in with Google
            </Button>
          ) : (
            <Button disabled={busy} onClick={() => void add()}>
              {busy && <Spinner />}
              {app.auth === "token" ? `Connect ${app.label}` : `Add ${app.label}`}
            </Button>
          )}
        </div>
      )}
      {app.added && app.auth === "token" && !app.connected && (
        <div className="flex justify-end">
          <Button disabled={busy} onClick={() => void add()}>
            {busy && <Spinner />}
            Connect {app.label}
          </Button>
        </div>
      )}
      {app.added && app.auth === "builtin" && !app.connected && app.id !== "github" && (
        <Button size="sm" variant="outline" onClick={openIntegrationsSettings}>
          Connect in Settings → Integrations
        </Button>
      )}
      <p className={cn("text-2xs text-muted-foreground", !app.added && "hidden")}>
        It's in the rail next to your threads.
      </p>
    </div>
  );
}
