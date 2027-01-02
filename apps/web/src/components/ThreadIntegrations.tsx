"use client";

import type {
  AppCatalogEntry,
  AppsState,
  DetectedIntegration,
  IntegrationId,
  IntegrationsDetectResult,
  IssuesListResult,
} from "@rigcode/contracts";
import { LayoutGridIcon } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { APPS_CHANGED_EVENT, request } from "../lib/connection";
import { prefillComposer } from "../lib/shortcuts";
import { set } from "../store";
import { AppDialog } from "./apps/AppDialog";
import { AppLogo } from "./apps/AppMark";
import { AppStore } from "./apps/AppStore";
import { GitHubDialog } from "./GitHubDialog";
import { SlackDialog } from "./SlackDialog";
import { TrackerDialog } from "./TrackerDialog";

const SETTINGS_TAB_KEY = "rig.settings.tab";

function openIntegrationsSettings() {
  try {
    localStorage.setItem(SETTINGS_TAB_KEY, "integrations");
  } catch {}
  set({ view: "settings" });
}

/**
 * Right-gutter rail of the apps the user added (GitHub, Slack, Sentry, …), and the button that
 * opens the App Store to add more. Nothing but that button until they add one.
 */
export function ThreadIntegrations({ projectId }: { projectId: string }) {
  const [apps, setApps] = useState<AppsState | null>(null);
  const [detected, setDetected] = useState<DetectedIntegration[]>([]);
  const [storeOpen, setStoreOpen] = useState(false);

  const loadApps = useCallback(async () => {
    try {
      setApps(await request<AppsState>({ type: "apps.list" }));
    } catch {
      // An older server without Apps: the rail stays empty.
      setApps({ apps: [] });
    }
  }, []);

  useEffect(() => {
    void loadApps();
    const reload = () => void loadApps();
    window.addEventListener(APPS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(APPS_CHANGED_EVENT, reload);
  }, [loadApps]);

  const added = apps?.apps.filter((a) => a.added) ?? [];
  const wantsDetection = added.some((a) => a.auth === "builtin");

  useEffect(() => {
    if (!wantsDetection) return;
    let cancelled = false;
    void request<IntegrationsDetectResult>({ type: "integrations.detect", projectId })
      .then((res) => !cancelled && setDetected(res.integrations))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [projectId, wantsDetection]);

  return (
    <TooltipProvider delayDuration={400}>
      <aside
        aria-label="Apps"
        className="pointer-events-none absolute inset-y-0 right-2 z-20 flex w-11 items-center max-md:hidden"
      >
        <ul className="pointer-events-auto flex max-h-[min(28rem,75%)] flex-col items-center gap-1.5 overflow-y-auto rounded-2xl border border-border/50 bg-background/70 p-1.5 shadow-sm backdrop-blur-md">
          {added.map((app) => (
            <li key={app.id}>
              {app.auth === "builtin" ? (
                <IntegrationChip
                  item={
                    detected.find((d) => d.id === app.id) ?? {
                      id: app.id as IntegrationId,
                      label: app.label,
                      presence: "available",
                      detail: app.connected ? "Checking…" : "Not connected yet",
                      canBrowse: false,
                    }
                  }
                  projectId={projectId}
                />
              ) : (
                <AppChip app={app} onSetUp={() => setStoreOpen(true)} />
              )}
            </li>
          ))}
          <li>
            <Tooltip>
              <TooltipTrigger asChild>
                <button
                  type="button"
                  aria-label="Add apps"
                  onClick={() => setStoreOpen(true)}
                  className={cn(
                    "flex size-8 items-center justify-center rounded-xl text-muted-foreground transition-all",
                    "hover:scale-105 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    added.length > 0 && "border border-dashed border-border",
                  )}
                >
                  <LayoutGridIcon className="size-4" />
                </button>
              </TooltipTrigger>
              <TooltipContent side="left" className="max-w-[14rem]">
                <p className="font-medium">Apps</p>
                <p className="text-muted-foreground">Add GitHub, Slack, Sentry, Figma and more</p>
              </TooltipContent>
            </Tooltip>
          </li>
        </ul>
      </aside>
      <AppStore
        state={apps}
        open={storeOpen}
        onOpenChange={setStoreOpen}
        onChange={(next) => setApps(next)}
      />
    </TooltipProvider>
  );
}

/** A connector app in the rail: opens its window, or the App Store when it lost its sign-in. */
function AppChip({ app, onSetUp }: { app: AppCatalogEntry; onSetUp: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={chipClass(app.connected ? "connected" : "available")}
            aria-label={app.label}
            onClick={() => (app.connected ? setOpen(true) : onSetUp())}
          >
            <AppLogo id={app.id} />
            {app.connected && (
              <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-emerald-500 ring-2 ring-background" />
            )}
          </button>
        </TooltipTrigger>
        <TooltipContent side="left" className="max-w-[14rem]">
          <p className="font-medium">{app.label}</p>
          <p className="text-muted-foreground">
            {app.connected
              ? app.views
                  .filter((v) => !v.nested)
                  .map((v) => v.label)
                  .join(" · ")
              : "Sign in again in Apps"}
          </p>
        </TooltipContent>
      </Tooltip>
      {app.connected && <AppDialog app={app} open={open} onOpenChange={setOpen} />}
    </>
  );
}

function IntegrationChip({ item, projectId }: { item: DetectedIntegration; projectId: string }) {
  const [open, setOpen] = useState(false);
  const mark = (
    <>
      <AppLogo id={item.id} />
      {item.presence === "connected" ? (
        <span className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-emerald-500 ring-2 ring-background" />
      ) : null}
    </>
  );

  if ((item.id === "github" || item.id === "gitlab" || item.id === "bitbucket") && item.canBrowse) {
    const what = item.id === "gitlab" ? "Merge requests" : "Pull requests";
    return (
      <>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={chipClass(item.presence)}
              aria-label={`${item.label} ${what.toLowerCase()} and branches`}
              onClick={() => setOpen(true)}
            >
              {mark}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-[14rem]">
            <p className="font-medium">{item.label}</p>
            <p className="text-muted-foreground">
              {what}
              {item.id === "github" ? ", leftover branches and issues" : " and leftover branches"}
            </p>
          </TooltipContent>
        </Tooltip>
        <GitHubDialog
          projectId={projectId}
          forge={item.id}
          mark={<AppLogo id={item.id} className="size-4" />}
          open={open}
          onOpenChange={setOpen}
        />
      </>
    );
  }

  if (item.id === "slack" && item.canBrowse) {
    return (
      <>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={chipClass(item.presence)}
              aria-label="Slack channels and messages"
              onClick={() => setOpen(true)}
            >
              {mark}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-[14rem]">
            <p className="font-medium">Slack</p>
            <p className="text-muted-foreground">{item.detail}</p>
          </TooltipContent>
        </Tooltip>
        <SlackDialog
          mark={<AppLogo id="slack" className="size-4" />}
          open={open}
          onOpenChange={setOpen}
        />
      </>
    );
  }

  if ((item.id === "linear" || item.id === "jira") && item.canBrowse) {
    return (
      <>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className={chipClass(item.presence)}
              aria-label={`My ${item.label} issues`}
              onClick={() => setOpen(true)}
            >
              {mark}
            </button>
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-[14rem]">
            <p className="font-medium">{item.label}</p>
            <p className="text-muted-foreground">Your issues by status</p>
          </TooltipContent>
        </Tooltip>
        <TrackerDialog
          tracker={item.id}
          mark={<AppLogo id={item.id} className="size-4" />}
          open={open}
          onOpenChange={setOpen}
        />
      </>
    );
  }

  if (item.canBrowse) {
    return (
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip>
          <TooltipTrigger asChild>
            <PopoverTrigger className={chipClass(item.presence)} aria-label={item.label}>
              {mark}
            </PopoverTrigger>
          </TooltipTrigger>
          <TooltipContent side="left" className="max-w-[14rem]">
            <p className="font-medium">{item.label}</p>
            <p className="text-muted-foreground">{item.detail}</p>
          </TooltipContent>
        </Tooltip>
        <PopoverContent align="center" side="left" className="w-72 p-0" sideOffset={10}>
          <BrowsePanel item={item} projectId={projectId} onClose={() => setOpen(false)} />
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          className={chipClass(item.presence)}
          aria-label={item.label}
          onClick={() => onSetupClick(item)}
        >
          {mark}
        </button>
      </TooltipTrigger>
      <TooltipContent side="left" className="max-w-[14rem]">
        <p className="font-medium">{item.label}</p>
        <p className="text-muted-foreground">{item.detail}</p>
      </TooltipContent>
    </Tooltip>
  );
}

function chipClass(presence: DetectedIntegration["presence"]) {
  return cn(
    "relative flex size-8 items-center justify-center rounded-xl transition-all",
    "hover:scale-105 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
    presence === "connected" && "bg-foreground/8 text-foreground",
    presence === "detected" && "bg-muted/80 text-foreground/75",
    // Not signed in: the colored logo is faded and gray until hovered.
    presence === "available" &&
      "bg-transparent opacity-55 grayscale hover:opacity-90 hover:grayscale-0",
  );
}

function onSetupClick(item: DetectedIntegration) {
  if (
    item.id === "linear" ||
    item.id === "jira" ||
    item.id === "bitbucket" ||
    item.id === "slack"
  ) {
    openIntegrationsSettings();
    toast.message(`Add ${item.label} in Integrations`);
    return;
  }
  if (item.id === "github") {
    prefillComposer(
      "Help me sign in to GitHub with `gh auth login`, then list open issues for this repo.",
    );
    return;
  }
  if (item.id === "gitlab") {
    prefillComposer(
      "Help me install the GitLab CLI and sign in with `glab auth login`, so Rig can show this repo's merge requests.",
    );
    return;
  }
  if (item.id === "teams") {
    toast.message("Teams is on this computer", {
      description: "Rig can't read Teams yet. Slack works: connect it in Settings → Integrations.",
    });
    return;
  }
  toast.message(item.detail);
}

function BrowsePanel({
  item,
  projectId,
  onClose,
}: {
  item: DetectedIntegration;
  projectId: string;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(true);
  const [issues, setIssues] = useState<IssuesListResult["issues"]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setBusy(true);
      setError(null);
      try {
        const res = await request<IssuesListResult>({
          type: "issues.list",
          projectId,
        });
        if (cancelled) return;
        const want =
          item.id === "github" || item.id === "linear" || item.id === "jira" ? item.id : null;
        const filtered = want
          ? res.issues.filter((i) => i.tracker === want || res.tracker === want)
          : res.issues;
        setIssues(filtered.length ? filtered : res.issues);
      } catch (e) {
        if (!cancelled) setError((e as Error).message || "Couldn't load issues");
      } finally {
        if (!cancelled) setBusy(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [item.id, projectId]);

  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-2 border-b px-3 py-2.5">
        <span className="flex size-6 items-center justify-center rounded-md bg-muted">
          <AppLogo id={item.id} className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-medium">{item.label}</div>
          <div className="truncate text-2xs text-muted-foreground">{item.detail}</div>
        </div>
      </div>
      <div className="max-h-56 overflow-y-auto">
        {busy ? (
          <div className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground">
            <Spinner className="size-3.5" /> Loading…
          </div>
        ) : error ? (
          <p className="px-3 py-4 text-xs text-destructive">{error}</p>
        ) : issues.length === 0 ? (
          <p className="px-3 py-4 text-xs text-muted-foreground">No open issues found.</p>
        ) : (
          <ul className="py-1">
            {issues.slice(0, 12).map((issue) => (
              <li key={issue.id}>
                <button
                  type="button"
                  className="flex w-full flex-col gap-0.5 px-3 py-2 text-left transition-colors hover:bg-muted/70"
                  onClick={() => {
                    const title = issue.title?.trim() || "Untitled";
                    prefillComposer(
                      `Work on ${issue.key}: ${title}${issue.url ? ` (${issue.url})` : ""}`,
                    );
                    onClose();
                  }}
                >
                  <span className="font-mono text-2xs text-muted-foreground">{issue.key}</span>
                  <span className="line-clamp-2 text-[13px] leading-snug">
                    {issue.title?.trim() || "Untitled"}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex gap-1 border-t p-1.5">
        <button
          type="button"
          className="flex-1 rounded-md px-2 py-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          onClick={() => {
            prefillComposer(
              `Using ${item.label}, summarize what’s actionable for me in this project right now.`,
            );
            onClose();
          }}
        >
          Ask agent
        </button>
        {(item.id === "linear" || item.id === "jira") && (
          <button
            type="button"
            className="rounded-md px-2 py-1.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            onClick={() => {
              openIntegrationsSettings();
              onClose();
            }}
          >
            Settings
          </button>
        )}
      </div>
    </div>
  );
}

export function IntegrationMark({ id, className }: { id: IntegrationId; className?: string }) {
  const cls = cn("size-4", className);
  switch (id) {
    case "github":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M12 2C6.477 2 2 6.586 2 12.253c0 4.527 2.865 8.367 6.839 9.72.5.094.682-.222.682-.482 0-.237-.009-.866-.014-1.7-2.782.618-3.369-1.37-3.369-1.37-.455-1.18-1.11-1.494-1.11-1.494-.908-.636.069-.623.069-.623 1.004.072 1.532 1.055 1.532 1.055.892 1.566 2.341 1.114 2.91.852.091-.662.35-1.114.636-1.37-2.22-.259-4.555-1.14-4.555-5.077 0-1.122.39-2.04 1.03-2.759-.103-.26-.447-1.302.098-2.714 0 0 .84-.275 2.75 1.053A9.35 9.35 0 0 1 12 6.844c.85.004 1.705.117 2.504.344 1.909-1.328 2.747-1.053 2.747-1.053.546 1.412.202 2.454.1 2.714.64.72 1.028 1.637 1.028 2.759 0 3.948-2.34 4.815-4.566 5.068.359.317.679.943.679 1.901 0 1.372-.012 2.477-.012 2.814 0 .263.18.58.688.481A10.01 10.01 0 0 0 22 12.253C22 6.586 17.523 2 12 2z" />
        </svg>
      );
    case "gitlab":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M23.955 13.177.045 13.157.76 9.317 3.18.855a.4.4 0 0 1 .76-.01L6.4 9.31h11.2l2.46-8.465a.4.4 0 0 1 .76.01l2.42 8.462 2.715 3.86Zm-1.56.51-3.25 7.75L12 23.5l-7.145-1.063-3.25-7.75h20.79Z" />
        </svg>
      );
    case "bitbucket":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M1.55 2.98A.86.86 0 0 0 .7 3.7l2.9 16.56a1.16 1.16 0 0 0 1.14.96h14.78a.86.86 0 0 0 .86-.72l2.9-16.8a.86.86 0 0 0-.85-1.02H1.55Zm13.7 11.6H8.8l-.9-4.72h8.2l-.85 4.72Z" />
        </svg>
      );
    case "linear":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M2.25 12a9.75 9.75 0 0 0 9.75 9.75A9.75 9.75 0 0 0 21.75 12 9.75 9.75 0 0 0 12 2.25 9.75 9.75 0 0 0 2.25 12Zm3.86 4.64A7.24 7.24 0 0 1 12 4.76v7.24L6.11 16.64Z" />
        </svg>
      );
    case "jira":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M11.53 2H3.47a.47.47 0 0 0-.33.8l8.06 8.06c.18.18.47.05.47-.2V2.47A.47.47 0 0 0 11.53 2Zm9.33 9.13-8.06-8.06a.47.47 0 0 0-.8.33v8.06c0 .26.13.39.2.47l8.06 8.06c.27.27.73.08.73-.33v-8.06a.47.47 0 0 0-.13-.47ZM12.47 22h8.06a.47.47 0 0 0 .33-.8l-8.06-8.06a.47.47 0 0 0-.47.2v8.19c0 .26.21.47.47.47Z" />
        </svg>
      );
    case "slack":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M6.2 15.2a2 2 0 1 1-2-2h2v2Zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5Zm2-8.2a2 2 0 1 1 2-2v2h-2Zm0 1a2 2 0 1 1 0 4h-5a2 2 0 1 1 0-4h5Zm8.2 2a2 2 0 1 1 2 2h-2v-2Zm-1 0a2 2 0 1 1-4 0v-5a2 2 0 1 1 4 0v5Zm-2 8.2a2 2 0 1 1-2 2v-2h2Zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5Z" />
        </svg>
      );
    case "teams":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M17.5 7.5a2.75 2.75 0 1 0 0-5.5 2.75 2.75 0 0 0 0 5.5ZM9 8.25A3.25 3.25 0 1 0 9 1.75a3.25 3.25 0 0 0 0 6.5Zm8.5.75c1.8 0 3.25 1.34 3.25 3v4.5A.75.75 0 0 1 20 17.25h-5.5V12c0-1.66-1.12-3.06-2.64-3.5.7-.16 1.42-.25 2.14-.25h3.5ZM3.75 9.5H11c1.24 0 2.25 1.01 2.25 2.25v8A1.75 1.75 0 0 1 11.5 21.5h-7A1.75 1.75 0 0 1 2.75 19.75v-8A2.25 2.25 0 0 1 5 9.5h-1.25Z" />
        </svg>
      );
  }
}
