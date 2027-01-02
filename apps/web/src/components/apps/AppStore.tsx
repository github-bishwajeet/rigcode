import type { AppCatalogEntry, AppsState } from "@rigcode/contracts";
import {
  ArrowLeftIcon,
  CheckIcon,
  ExternalLinkIcon,
  InfoIcon,
  PackageCheckIcon,
  PackageOpenIcon,
  SearchIcon,
  SearchXIcon,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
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
import { AppIcon } from "./AppMark";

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
  const [managing, setManaging] = useState(false);
  const [query, setQuery] = useState("");
  const app = state?.apps.find((a) => a.id === picked) ?? null;
  const installed = useMemo(() => (state?.apps ?? []).filter((a) => a.added), [state]);

  const q = query.trim().toLowerCase();
  // Installed apps live under "Manage installed apps"; a search still finds them.
  const shown = useMemo(
    () =>
      (state?.apps ?? []).filter((a) =>
        q ? `${a.label} ${a.description} ${a.category}`.toLowerCase().includes(q) : !a.added,
      ),
    [state, q],
  );

  const back = () => {
    if (picked) setPicked(null);
    else setManaging(false);
  };
  const title = app ? app.label : managing ? "Installed apps" : "Apps";
  const description = app
    ? app.description
    : managing
      ? "The apps in the rail next to your threads. Remove one to take it off and forget its sign-in."
      : "Add the apps you work with. They show up next to your threads, and the agent can take things from them.";

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          setPicked(null);
          setManaging(false);
        }
      }}
    >
      <DialogContent className="flex h-[min(38rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="gap-1 border-b px-5 pt-4 pb-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-base">
            {(app || managing) && (
              <Button variant="ghost" size="icon-xs" aria-label="Back" onClick={back}>
                <ArrowLeftIcon />
              </Button>
            )}
            {title}
          </DialogTitle>
          <DialogDescription className="text-xs">{description}</DialogDescription>
        </DialogHeader>
        {app ? (
          <AppDetail app={app} onChange={onChange} onDone={() => setPicked(null)} />
        ) : managing ? (
          <InstalledApps apps={installed} onPick={setPicked} onChange={onChange} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            <div className="mb-4 flex items-center gap-3">
              <div className="relative flex-1">
                <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search apps"
                  aria-label="Search apps"
                  className="h-8 w-full rounded-md border bg-background pr-2 pl-8 text-sm outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                />
              </div>
              {installed.length > 0 && (
                <button
                  type="button"
                  onClick={() => setManaging(true)}
                  className="shrink-0 text-xs font-medium text-primary hover:underline"
                >
                  Manage installed apps ({installed.length})
                </button>
              )}
            </div>
            {!state ? (
              <div className="flex items-center gap-2 py-6 text-xs text-muted-foreground">
                <Spinner className="size-3.5" /> Loading…
              </div>
            ) : shown.length ? (
              <ul className="grid grid-cols-3 gap-3 sm:grid-cols-4">
                {shown.map((a) => (
                  <li key={a.id}>
                    <button
                      type="button"
                      title={a.description}
                      onClick={() => setPicked(a.id)}
                      className="relative flex aspect-square w-full flex-col items-center justify-center gap-2 rounded-2xl border bg-card/50 p-2 text-center transition-colors outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50"
                    >
                      {a.added && (
                        <CheckIcon
                          aria-label="Installed"
                          className="absolute top-2 right-2 size-3.5 text-emerald-600 dark:text-emerald-400"
                        />
                      )}
                      <AppIcon id={a.id} className="size-12 sm:size-14" />
                      <span className="w-full min-w-0">
                        <span className="block truncate text-xs font-medium sm:text-sm">
                          {a.label}
                        </span>
                        <span className="block truncate text-2xs text-muted-foreground">
                          {a.category}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState
                icon={q ? SearchXIcon : PackageCheckIcon}
                title={q ? `No apps match "${query.trim()}"` : "You've added every app"}
                body={
                  q
                    ? "Check the spelling, or try a name like Sentry, Notion or Google Drive."
                    : "Manage them from Manage installed apps."
                }
                action={
                  q ? (
                    <Button size="sm" variant="outline" onClick={() => setQuery("")}>
                      Clear search
                    </Button>
                  ) : undefined
                }
              />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function EmptyState({
  icon: Icon,
  title,
  body,
  action,
}: {
  icon: typeof SearchIcon;
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <span className="mb-4 flex size-14 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
        <Icon className="size-7" />
      </span>
      <p className="max-w-full truncate text-sm font-medium">{title}</p>
      <p className="mt-1 max-w-xs text-xs text-muted-foreground">{body}</p>
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

/** Asks, then takes the app off the rail. Returns whether it was removed. */
async function removeApp(app: AppCatalogEntry, onChange: (state: AppsState) => void) {
  const ok = await confirmAction({
    title: `Remove ${app.label}?`,
    description:
      app.auth === "builtin"
        ? "It leaves the rail. Its sign-in in Settings → Integrations stays."
        : "It leaves the rail, and Rig forgets the sign-in it saved for it.",
    confirmLabel: "Remove",
    destructive: true,
  });
  if (!ok) return false;
  try {
    onChange(await request<AppsState>({ type: "apps.remove", app: app.id }));
    toast.success(`${app.label} removed`);
    return true;
  } catch (e) {
    toast.error(errText(e));
    return false;
  }
}

const statusOf = (app: AppCatalogEntry) =>
  app.account ? `Signed in as ${app.account}` : app.connected ? "Connected" : "Not connected yet";

function InstalledApps({
  apps,
  onPick,
  onChange,
}: {
  apps: AppCatalogEntry[];
  onPick: (id: AppCatalogEntry["id"]) => void;
  onChange: (state: AppsState) => void;
}) {
  if (!apps.length)
    return (
      <EmptyState
        icon={PackageOpenIcon}
        title="No apps installed"
        body="Go back to add the apps you work with."
      />
    );
  return (
    <ul className="min-h-0 flex-1 divide-y overflow-y-auto px-4 py-2">
      {apps.map((a) => (
        <li key={a.id} className="flex items-center gap-3 py-2.5">
          <button
            type="button"
            onClick={() => onPick(a.id)}
            className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <AppIcon id={a.id} className="size-9 rounded-lg" />
            <span className="min-w-0">
              <span className="block truncate text-sm font-medium">{a.label}</span>
              <span
                className={cn(
                  "block truncate text-xs",
                  a.connected || a.account
                    ? "text-muted-foreground"
                    : "text-amber-600 dark:text-amber-400",
                )}
              >
                {statusOf(a)}
              </span>
            </span>
          </button>
          <Button size="sm" variant="outline" onClick={() => void removeApp(a, onChange)}>
            Remove
          </Button>
        </li>
      ))}
    </ul>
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
    if (await removeApp(app, onChange)) onDone();
  };

  return (
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
      <div className="flex items-center gap-3">
        <AppIcon id={app.id} />
        <div className="min-w-0 flex-1 text-sm">
          <p className="font-medium">{app.label}</p>
          <p className="text-xs text-muted-foreground">
            {app.added ? `Installed · ${statusOf(app)}` : app.category}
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

      {app.note && !app.connected && (
        <p className="flex gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-200">
          <InfoIcon className="mt-px size-3.5 shrink-0" />
          {app.note}
        </p>
      )}

      {error && <p className="text-sm text-destructive">{error}</p>}
      {waiting && !app.connected && (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" /> Finish signing in in your browser…
          {/* Google can stop the sign-in on its own page (a block or a user limit) and never come
              back, so the wait can be dropped; signing in again replaces it. */}
          <button
            type="button"
            className="ml-auto font-medium text-primary hover:underline"
            onClick={() => setWaiting(false)}
          >
            Cancel
          </button>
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
