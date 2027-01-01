import { Cloud, PanelLeft } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { Toaster } from "@/components/ui/sonner";
import { Spinner } from "@/components/ui/spinner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ActivityPanel } from "./components/ActivityPanel";
import { AgentsPanel } from "./components/AgentsPanel";
import { CleanupPanel } from "./components/CleanupPanel";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmHost } from "./components/confirm";
import { Intro } from "./components/Intro";
import { LocalModelsPanel } from "./components/LocalModelsPanel";
import { MenuButton } from "./components/mobile/MenuButton";
import {
  ComputerOnly,
  EnvironmentButton,
  PairPhone,
  PhoneStatus,
} from "./components/mobile/PairPhone";
import {
  PullIndicator,
  refreshApp,
  usePullToRefresh,
  useRefreshKey,
} from "./components/mobile/PullToRefresh";
import { pairFromWebLink } from "./components/mobile/pair";
import { NewsPanel } from "./components/NewsPanel";
import {
  CrashAsk,
  NoticeStack,
  PillButton,
  ServerWarnings,
  StatusPill,
  UsageAsk,
} from "./components/Notices";
import { Onboarding } from "./components/Onboarding";
import { ReviewRequestsWatcher } from "./components/ReviewRequests";
import { openSettingsTab, SettingsPanel } from "./components/SettingsPanel";
import { FocusSidebar, SidebarFrame } from "./components/Sidebar";
import { SkillsPanel } from "./components/SkillsPanel";
import { SyncPanel } from "./components/SyncPanel";
import { SetupGuide } from "./components/setup/SetupGuide";
import { ThreadEmptyState } from "./components/ThreadEmptyState";
import { ThreadView } from "./components/ThreadView";
import { UsagePanel } from "./components/UsagePanel";
import { Wordmark } from "./components/Wordmark";
import { useComputers } from "./lib/computers";
import { desktop } from "./lib/desktop";
import { useFocusMode, useMacInset, useNarrow } from "./lib/narrow";
import { mobile, touch, web } from "./lib/native";
import {
  applyPopOutSelection,
  bootPopOutParams,
  installPopOutDockOnClose,
  isPopOutWindow,
} from "./lib/pop-out";
import { setSetting } from "./lib/settings";
import { toggleSidebar } from "./lib/sidebar-layout";
import { cn } from "./lib/utils";
import { type ConnStatus, hasBooted, useRig } from "./store";

const VIEW_TITLES: Record<string, string> = {
  agents: "Agents",
  skills: "Skills",
  sync: "Sync",
  usage: "Usage",
  models: "Local models",
  activity: "Activity",
  cleanup: "Clean up",
  news: "News",
  settings: "Settings",
};

export function App() {
  return (
    <TooltipProvider delayDuration={400}>
      <Main />
      {!mobile && <SetupGuide />}
      <ConfirmHost />
      {web && <WebPairLink />}
      <CommandPalette />
      <Toaster position={touch ? "top-center" : "bottom-right"} />
      <ReviewRequestsWatcher />
      <Intro />
    </TooltipProvider>
  );
}

function Main() {
  const status = useRig((s) => s.status);
  const server = useRig((s) => s.server);
  const hasProjects = useRig((s) => Object.keys(s.projects).length > 0);
  const thread = useRig((s) => (s.selectedThreadId ? s.threads[s.selectedThreadId] : undefined));
  const threads = useRig((s) => s.threads);
  const threadGroups = useRig((s) => s.threadGroups);
  const view = useRig((s) => s.view);
  const popout = isPopOutWindow();
  // Kept for this page load: once Rig has connected before, a refresh should not cover the app.
  const [returning] = useState(() => hasBooted());
  const showStatus = useConnectionBanner(status) && !mobile;
  const narrow = useNarrow();
  const macInset = useMacInset();
  const focusMode = useFocusMode();
  const paired = useComputers((s) => s.activeId !== null);
  // Phone app, first run: the welcome page already says it isn't connected.
  const welcome = mobile && !paired && !hasProjects && !thread && !(view in OWN_PAGES);
  // Phone app: pull down from the top of any page to connect again and reload it.
  const mainRef = useRef<HTMLElement>(null);
  const pullState = usePullToRefresh(mainRef, refreshApp, touch);
  const refreshKey = useRefreshKey();

  // Detached windows: select ?threadId= / ?groupId= once the snapshot is in, and clear
  // the group's poppedOut flag when this window closes.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the snapshot fills threads and groups
  useEffect(() => {
    if (!bootPopOutParams()?.popout) return;
    if (status !== "connected") return;
    applyPopOutSelection();
  }, [status, threads, threadGroups]);

  useEffect(() => installPopOutDockOnClose(), []);

  // The phone app never waits for a Mac: it opens straight into the app.
  if (!server && !returning && !mobile)
    return (
      <div className="titlebar flex h-full items-center justify-center text-muted-foreground">
        <div className="flex flex-col items-center text-center">
          <Wordmark className="mb-4 h-5 text-foreground" />
          <p className="flex items-center gap-2 text-[13px]">
            <Spinner />
            {status === "connecting"
              ? "Connecting to Rig…"
              : "Waiting for the Rig server to start…"}
          </p>
          {!desktop && (
            <p className="mt-2 text-sm text-muted-foreground/70">
              Run `bun dev` in the project folder if it isn't running.
            </p>
          )}
        </div>
      </div>
    );

  return (
    <div className="flex h-full min-w-0 flex-col overflow-hidden">
      <div className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {!popout && !focusMode && <SidebarFrame />}
        {focusMode && <FocusSidebar />}
        {focusMode && <FocusCorner />}
        <main
          ref={mainRef}
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-background"
        >
          <PullIndicator {...pullState} />
          <NoticeStack>
            {/* The desktop on one of its cloud computers says what the phone would. */}
            {mobile || paired
              ? !welcome && <PhoneStatus />
              : showStatus && (
                  <StatusPill busy>
                    {status === "disconnected"
                      ? "Lost connection to Rig. Reconnecting…"
                      : "Connecting to Rig…"}
                  </StatusPill>
                )}
            {!mobile && !paired && <CloudWorkNotice />}
            {!!server?.warnings.length && <ServerWarnings warnings={server.warnings} />}
            <UsageAsk />
            <CrashAsk />
          </NoticeStack>
          {(view !== "thread" || !thread) && desktop && !narrow && (
            <div className="titlebar h-[52px] shrink-0" />
          )}
          {/* Narrow layout: one bar, which in the desktop app is also the title bar. */}
          {narrow && (view !== "thread" || !thread) && (
            <div
              className={cn(
                "flex h-12 shrink-0 items-center gap-2 border-b px-3",
                desktop && "titlebar h-[52px]",
                macInset && "titlebar-mac-inset",
              )}
            >
              <MenuButton />
              {view === "thread" ? (
                <Wordmark className="h-3 text-foreground" />
              ) : (
                <span className="truncate text-sm font-medium">{VIEW_TITLES[view] ?? view}</span>
              )}
              <span className="flex-1" />
              <EnvironmentButton />
            </div>
          )}
          <Fragment key={refreshKey}>
            {mobile && status !== "connected" && view in COMPUTER_ONLY ? (
              <ComputerOnly view={view} />
            ) : view === "agents" ? (
              <AgentsPanel />
            ) : view === "skills" ? (
              <SkillsPanel />
            ) : view === "sync" ? (
              <SyncPanel />
            ) : view === "usage" ? (
              <UsagePanel />
            ) : view === "models" ? (
              <LocalModelsPanel />
            ) : view === "activity" ? (
              <ActivityPanel />
            ) : view === "cleanup" ? (
              <CleanupPanel />
            ) : view === "news" ? (
              <NewsPanel />
            ) : view === "settings" ? (
              <SettingsPanel />
            ) : thread ? (
              <ThreadView key={thread.id} thread={thread} />
            ) : mobile && !paired && !hasProjects ? (
              <PairPhone />
            ) : !server && !mobile ? (
              <div className="flex flex-1 items-center justify-center text-[13px] text-muted-foreground">
                <span className="flex items-center gap-2">
                  <Spinner /> Connecting to Rig…
                </span>
              </div>
            ) : hasProjects ? (
              <ThreadEmptyState />
            ) : (
              <Onboarding />
            )}
          </Fragment>
        </main>
      </div>
    </div>
  );
}

/** Views with their own page, not the thread area. */
const OWN_PAGES = {
  agents: 1,
  skills: 1,
  sync: 1,
  usage: 1,
  models: 1,
  activity: 1,
  news: 1,
  settings: 1,
};

/** Pages that only show what's on the computer; the phone app can't show them offline. */
const COMPUTER_ONLY = {
  agents: 1,
  skills: 1,
  usage: 1,
  sync: 1,
  models: 1,
  activity: 1,
  cleanup: 1,
  news: 1,
};

/** A dropped connection shows at once. The first connect of a reload stays quiet unless it takes a moment. */
function useConnectionBanner(status: ConnStatus) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (status === "connected") {
      setSlow(false);
      return;
    }
    if (status !== "connecting") return;
    const timer = setTimeout(() => setSlow(true), 500);
    return () => clearTimeout(timer);
  }, [status]);
  if (status === "disconnected") return true;
  return status === "connecting" && slow;
}

/** Desktop: the cloud computer did work while this one was away. */
function CloudWorkNotice() {
  const cloud = useRig((s) => s.cloud);
  const projects = useRig((s) => s.projects);
  const [closed, setClosed] = useState<string | null>(null);
  const waiting = cloud?.projects.filter((p) => p.pendingWork) ?? [];
  // A phone is paired but there's no cloud computer to carry on while this one is off.
  if (cloud?.phonePaired && !cloud.computer && !cloud.progress && cloud.error && closed !== "setup")
    return (
      <StatusPill
        icon={<Cloud className="size-3.5 shrink-0 text-muted-foreground" />}
        action={<PillButton onClick={() => openSettingsTab("cloud")}>Set up</PillButton>}
        onDismiss={() => setClosed("setup")}
      >
        Your phone can't work while this computer is off until the cloud computer is set up
      </StatusPill>
    );
  if (!waiting.length) return null;
  const names = waiting.map((p) => projects[p.projectId]?.name ?? "a project").join(", ");
  // Closed for this list of projects; new work brings it back.
  if (closed === names) return null;
  return (
    <StatusPill
      icon={<Cloud className="size-3.5 shrink-0 text-muted-foreground" />}
      action={<PillButton onClick={() => openSettingsTab("cloud")}>Review</PillButton>}
      onDismiss={() => setClosed(names)}
    >
      The cloud computer worked on {names} while you were away
    </StatusPill>
  );
}

/** Focus mode hides the sidebar, so the way to it, and out of Focus, stays in a corner. */
function FocusCorner() {
  const mod = navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl+";
  const chip =
    "inline-flex items-center gap-1.5 rounded-full border bg-background/80 px-3 py-1 text-xs text-muted-foreground shadow-sm backdrop-blur transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none";
  return (
    <div className="absolute bottom-3 left-3 z-30 flex gap-1.5">
      <button
        type="button"
        onClick={toggleSidebar}
        title={`Sidebar (${mod}B), or point at the window's left edge`}
        data-rig="focus-exit"
        className={chip}
      >
        <PanelLeft className="size-3.5" />
        Sidebar
      </button>
      <button
        type="button"
        onClick={() => setSetting("focus", false)}
        title={`Leave Focus mode (${mod}⇧F)`}
        data-rig="focus-exit"
        className={chip}
      >
        Leave Focus
      </button>
    </div>
  );
}

/**
 * Rig on the web: pairs from a computer's browser link (`#pair=…`), on load and when one is
 * pasted into the address bar of an open tab. Mounted after ConfirmHost so it can ask first.
 */
function WebPairLink() {
  useEffect(() => {
    void pairFromWebLink();
    const onHash = () => void pairFromWebLink();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return null;
}
