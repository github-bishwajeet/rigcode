import {
  Check,
  ChevronDown,
  ClipboardPaste,
  CloudIcon,
  Globe,
  Laptop,
  QrCode,
  RefreshCw,
  Settings2,
  UserRound,
  Wifi,
} from "lucide-react";
import { useEffect, useState } from "react";
import { create } from "zustand";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useCloudWake, wakeCloud, wakingNow } from "@/lib/cloud-wake";
import {
  type Computer,
  cloudsOf,
  THIS_MAC,
  untouchedSinceAutoMove,
  useComputers,
} from "@/lib/computers";
import { reconnect } from "@/lib/connection";
import { useNarrow } from "@/lib/narrow";
import { hasNative, mobile, type NativeAccount, native, thisDevice, web } from "@/lib/native";
import { RelaySocket } from "@/lib/relay-socket";
import { cn } from "@/lib/utils";
import { set, showToast, useRig } from "../../store";
import { PillButton, StatusPill } from "../Notices";
import { openSettingsTab } from "../SettingsPanel";
import { Wordmark } from "../Wordmark";
import {
  findWithAccount,
  pairWithCode,
  scanAndPair,
  switchComputer,
  switchEnvironment,
} from "./pair";

/** Scan (phone app), find through the account, or paste a code. Welcome screen and Settings. */
export function PairControls({ findButton = true }: { findButton?: boolean }) {
  const [busy, setBusy] = useState<"scan" | "find" | null>(null);
  const [pasting, setPasting] = useState(!hasNative());
  const [code, setCode] = useState("");

  const scan = async () => {
    setBusy("scan");
    try {
      await scanAndPair();
    } catch (err) {
      showToast((err as Error).message);
      setPasting(true);
    }
    setBusy(null);
  };

  const find = async () => {
    setBusy("find");
    await findWithAccount();
    setBusy(null);
  };

  return (
    <div className="space-y-2">
      {hasNative() && (
        <Button className="w-full" size="lg" disabled={!!busy} onClick={() => void scan()}>
          {busy === "scan" ? <Spinner /> : <QrCode />} Scan the QR code
        </Button>
      )}
      {hasNative() && findButton && (
        <Button
          className="w-full"
          size="lg"
          variant="outline"
          disabled={!!busy}
          onClick={() => void find()}
        >
          {busy === "find" ? <Spinner /> : <UserRound />} Find my computer with my account
        </Button>
      )}
      {pasting ? (
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (pairWithCode(code)) setCode("");
          }}
        >
          <Input
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={web ? "https://app.rig.jeetstack.com/#pair=…" : "rigcode://pair?…"}
            aria-label={web ? "Browser link" : "Pairing link"}
            className="font-mono text-xs"
          />
          <Button type="submit" variant="outline" disabled={!code.trim()}>
            Pair
          </Button>
        </form>
      ) : (
        <Button variant="ghost" size="sm" className="w-full" onClick={() => setPasting(true)}>
          <ClipboardPaste /> Paste a pairing link instead
        </Button>
      )}
    </div>
  );
}

/**
 * First screen on a phone that hasn't paired yet: sign in with the account Rig uses on the
 * computer (it's then found on the Wi‑Fi), or scan its QR code. Everything else stays reachable
 * from the menu.
 */
export function PairPhone() {
  const narrow = useNarrow();
  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto p-6">
      <div className="w-full max-w-md">
        <div className="mb-6 flex flex-col items-center text-center">
          <Wordmark className="mb-5 h-7 text-foreground" />
          <h1 className="text-xl font-semibold tracking-tight">Connect to your computer</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            Your agents run in Rig on your Mac or Windows PC. Connect this {thisDevice} to see your
            threads, send messages and approve changes from anywhere.
          </p>
        </div>
        <Card>
          <CardContent className="space-y-5">
            {hasNative() && (
              <>
                <AccountConnect />
                <div className="flex items-center gap-3 text-2xs tracking-wide text-muted-foreground uppercase">
                  <span className="h-px flex-1 bg-border" />
                  or pair with a QR code
                  <span className="h-px flex-1 bg-border" />
                </div>
              </>
            )}
            <ol className="space-y-3 text-sm">
              <li className="flex gap-3">
                <Laptop className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <span>
                  On your computer, open Rig and go to <b>Settings → Mobile</b>.
                </span>
              </li>
              {web ? (
                <>
                  <li className="flex gap-3">
                    <Wifi className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span>
                      Turn on <b>Allow phones on Wi‑Fi</b> and <b>Reach this Mac away from Wi‑Fi</b>
                      .
                    </span>
                  </li>
                  <li className="flex gap-3">
                    <Globe className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span>
                      Open its <b>browser link</b> in this browser, or copy it and paste it here.
                    </span>
                  </li>
                </>
              ) : (
                <>
                  <li className="flex gap-3">
                    <Wifi className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span>Turn on Allow phones on Wi‑Fi, with both on the same Wi‑Fi.</span>
                  </li>
                  <li className="flex gap-3">
                    <QrCode className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                    <span>Scan the QR code it shows.</span>
                  </li>
                </>
              )}
            </ol>
            <PairControls findButton={false} />
          </CardContent>
        </Card>
        {/* The wide layout already shows the sidebar. */}
        {narrow && (
          <Button
            variant="link"
            size="sm"
            className="mt-3 w-full text-muted-foreground"
            onClick={() => set({ drawerOpen: true })}
          >
            Look around first
          </Button>
        )}
      </div>
    </div>
  );
}

/** Welcome screen: Google / GitHub sign-in, then finds the computer on this account. */
function AccountConnect() {
  const [account, setAccount] = useState<NativeAccount | null>(null);
  const [busy, setBusy] = useState<"google" | "github" | "find" | null>(null);

  useEffect(() => {
    void native("account", {})
      .then(setAccount)
      .catch(() => setAccount({ signedIn: false, userId: null, email: null }));
  }, []);

  const find = async () => {
    setBusy("find");
    await findWithAccount();
    setBusy(null);
  };

  const signIn = async (provider: "google" | "github") => {
    setBusy(provider);
    try {
      const next = await native("signIn", { provider });
      setAccount(next);
      if (next.signedIn) {
        setBusy("find");
        await findWithAccount();
      }
    } catch (err) {
      showToast((err as Error).message);
    }
    setBusy(null);
  };

  if (!account)
    return (
      <div className="flex items-center justify-center py-3">
        <Spinner />
      </div>
    );

  return (
    <div className="space-y-2">
      {account.signedIn ? (
        <>
          <p className="text-center text-xs text-muted-foreground">
            Signed in as <span className="text-foreground">{account.email ?? "you"}</span>
          </p>
          <Button className="w-full" size="lg" disabled={!!busy} onClick={() => void find()}>
            {busy ? <Spinner /> : <UserRound />} Find my computer
          </Button>
        </>
      ) : (
        <>
          <Button
            className="w-full"
            size="lg"
            disabled={!!busy}
            onClick={() => void signIn("google")}
          >
            {busy === "google" ? <Spinner /> : <GoogleMark />} Continue with Google
          </Button>
          <Button
            className="w-full"
            size="lg"
            variant="outline"
            disabled={!!busy}
            onClick={() => void signIn("github")}
          >
            {busy === "github" ? <Spinner /> : <GitHubMark />} Continue with GitHub
          </Button>
          {busy === "find" && (
            <p className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
              <Spinner className="size-3" /> Looking for your computer on this Wi‑Fi…
            </p>
          )}
        </>
      )}
      <p className="text-center text-2xs leading-relaxed text-muted-foreground">
        Use the account you signed into Rig with on your computer. The first time, both need to be
        on the same Wi‑Fi; after that it works from anywhere.
      </p>
    </div>
  );
}

export function GoogleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden>
      <path
        fill="#4285F4"
        d="M22.6 12.2c0-.8-.1-1.5-.2-2.2H12v4.2h5.9a5 5 0 0 1-2.2 3.3v2.7h3.6c2.1-1.9 3.3-4.8 3.3-8z"
      />
      <path
        fill="#34A853"
        d="M12 23c3 0 5.5-1 7.3-2.7l-3.6-2.7c-1 .7-2.2 1.1-3.7 1.1-2.9 0-5.3-1.9-6.2-4.5H2.1v2.8A11 11 0 0 0 12 23z"
      />
      <path fill="#FBBC05" d="M5.8 14.2a6.6 6.6 0 0 1 0-4.4V7H2.1a11 11 0 0 0 0 10l3.7-2.8z" />
      <path
        fill="#EA4335"
        d="M12 5.4c1.6 0 3.1.6 4.2 1.7l3.2-3.2A11 11 0 0 0 2.1 7l3.7 2.8C6.7 7.3 9.1 5.4 12 5.4z"
      />
    </svg>
  );
}

export function GitHubMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" fill="currentColor" aria-hidden>
      <path d="M12 .5a11.5 11.5 0 0 0-3.6 22.4c.6.1.8-.3.8-.6v-2c-3.2.7-3.9-1.5-3.9-1.5-.5-1.3-1.3-1.7-1.3-1.7-1-.7.1-.7.1-.7 1.2.1 1.8 1.2 1.8 1.2 1 1.8 2.8 1.3 3.5 1 .1-.8.4-1.3.7-1.6-2.6-.3-5.3-1.3-5.3-5.7 0-1.3.5-2.3 1.2-3.1-.1-.3-.5-1.5.1-3.1 0 0 1-.3 3.3 1.2a11.5 11.5 0 0 1 6 0C17.7 3.6 18.7 4 18.7 4c.6 1.6.2 2.8.1 3.1.8.8 1.2 1.8 1.2 3.1 0 4.4-2.7 5.4-5.3 5.7.4.4.8 1.1.8 2.2v3.3c0 .3.2.7.8.6A11.5 11.5 0 0 0 12 .5z" />
    </svg>
  );
}

const NEEDS: Record<string, string> = {
  agents: "the coding agents installed on it",
  usage: "what your threads cost",
  sync: "threads from other apps to import",
  models: "its local models",
  activity: "what's running on it",
};

/**
 * Phone app, no live connection: pages that only show what's on the computer (agents, usage, …)
 * say so once instead of loading, spinning and failing.
 */
export function ComputerOnly({ view }: { view: string }) {
  const status = useRig((s) => s.status);
  const paired = useComputers((s) => s.computers.find((c) => c.id === s.activeId));
  return (
    <div className="flex flex-1 items-center justify-center p-6">
      <div className="max-w-xs text-center">
        <Laptop className="mx-auto mb-3 size-6 text-muted-foreground" />
        {status === "connecting" && paired ? (
          <p className="flex items-center justify-center gap-2 text-sm text-muted-foreground">
            <Spinner /> Connecting to {paired.name}…
          </p>
        ) : (
          <>
            <p className="text-sm font-medium">
              {paired ? `${paired.name} is offline` : "Not connected to a computer"}
            </p>
            <p className="mt-1.5 text-[13px] text-muted-foreground">
              Connect to your computer to see {NEEDS[view] ?? "this"}.
            </p>
            <Button
              className="mt-4"
              size="sm"
              variant="outline"
              onClick={() => (paired ? reconnect() : set({ view: "settings" }))}
            >
              {paired ? (
                <>
                  <RefreshCw /> Try again
                </>
              ) : (
                "Connect"
              )}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

// No ring or hard shadow edge: a soft, wide shadow lifts it off the page instead.
const MENU_CLASS =
  "w-64 p-1 ring-0 shadow-[0_8px_28px_-6px_rgb(0_0_0/0.18)] dark:shadow-[0_8px_28px_-6px_rgb(0_0_0/0.6)]";

const dotFor = (status: string) =>
  status === "connected"
    ? "bg-emerald-500"
    : status === "connecting"
      ? "bg-amber-400 animate-pulse"
      : "bg-muted-foreground/50";

const stateFor = (status: string) =>
  status === "connected" ? "connected" : status === "connecting" ? "connecting" : "offline";

/** The header button naming the environment in use, with a dot for its connection state. */
function EnvironmentTrigger({
  icon: Icon,
  name,
  state,
  dot,
  compact,
}: {
  icon: typeof Laptop;
  name: string;
  state: string;
  dot: string;
  compact: boolean;
}) {
  return (
    <DropdownMenuTrigger asChild>
      <button
        type="button"
        aria-label={`Environment: ${name}, ${state}. Switch environment`}
        className="flex h-7 min-w-0 shrink items-center gap-1.5 rounded-md px-2 text-xs font-medium text-foreground/80 outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring/50 animate-in fade-in duration-300"
      >
        <span className="relative shrink-0">
          <Icon className="size-3.5 text-muted-foreground" />
          <span
            aria-hidden
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full ring-1 ring-background",
              dot,
            )}
          />
        </span>
        <span className={cn("truncate", compact ? "max-w-[5.5rem]" : "max-w-[12rem]")}>{name}</span>
        <ChevronDown className="size-3 shrink-0 opacity-60" />
      </button>
    </DropdownMenuTrigger>
  );
}

/**
 * Desktop app header: this Mac or one of its cloud computers (GitHub Codespaces), the same menu
 * the phone has. Picking a cloud computer points this window at it through the relay, as the
 * phone does; this Mac keeps running everything of its own meanwhile. Hidden until this Mac has
 * a cloud computer.
 */
function DesktopEnvironmentButton({ compact }: { compact: boolean }) {
  const computers = useComputers((s) => s.computers);
  const active = useComputers((s) => s.computers.find((c) => c.id === s.activeId));
  const status = useRig((s) => s.status);
  const clouds = cloudsOf(computers, THIS_MAC);
  if (!clouds.length && !active) return null;
  const state = stateFor(status);
  const entries: { id: string | null; name: string; cloud: boolean }[] = [
    { id: null, name: "This Mac", cloud: false },
    ...clouds.map((c) => ({ id: c.id, name: c.name, cloud: true })),
  ];
  return (
    <DropdownMenu>
      <EnvironmentTrigger
        icon={active ? CloudIcon : Laptop}
        name={active?.name ?? "This Mac"}
        state={state}
        dot={dotFor(status)}
        compact={compact}
      />
      <DropdownMenuContent
        align="end"
        className={MENU_CLASS}
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <DropdownMenuLabel className="text-2xs font-normal text-muted-foreground">
          Environment
        </DropdownMenuLabel>
        {entries.map((e) => {
          const isActive = e.id === (active?.id ?? null);
          const EIcon = e.cloud ? CloudIcon : Laptop;
          const note = isActive
            ? state === "connected"
              ? "In use"
              : state === "connecting"
                ? "Connecting…"
                : "Offline"
            : e.cloud
              ? "Cloud computer · wakes when you use it"
              : "Runs on this computer";
          return (
            <DropdownMenuItem
              key={e.id ?? THIS_MAC}
              className="gap-2"
              onSelect={() => {
                if (!isActive) switchEnvironment(e.id);
              }}
            >
              <EIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{e.name}</span>
                <span className="block truncate text-2xs text-muted-foreground">{note}</span>
              </span>
              {isActive && <Check className="size-3.5 shrink-0" />}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="gap-2 text-xs"
          onSelect={() => {
            // Cloud settings live on this Mac.
            if (active) switchEnvironment(null);
            openSettingsTab("cloud");
          }}
        >
          <Settings2 className="size-3.5 text-muted-foreground" /> Cloud settings
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Whether the cloud computer's own computer is online again, for the header menu. */
const useHomeState = create<{ homeOnline: boolean }>(() => ({ homeOnline: false }));

/**
 * Phone app header: the environment in use (a computer or a cloud computer) by name, always on
 * show, with its connection state. Tapping it lists the others to switch to.
 */
export function EnvironmentButton({ compact = false }: { compact?: boolean }) {
  const computers = useComputers((s) => s.computers);
  const paired = useComputers((s) => s.computers.find((c) => c.id === s.activeId));
  const status = useRig((s) => s.status);
  const homeOnline = useHomeState((s) => s.homeOnline);
  if (!mobile) return <DesktopEnvironmentButton compact={compact} />;
  if (!paired) return null;
  const Icon = paired.cloud ? CloudIcon : Laptop;
  const home = paired.cloud ? computers.find((c) => c.id === paired.cloud?.from) : undefined;
  const dot = dotFor(status);
  const state = stateFor(status);
  return (
    <DropdownMenu>
      <EnvironmentTrigger
        icon={Icon}
        name={paired.name}
        state={state}
        dot={dot}
        compact={compact}
      />
      <DropdownMenuContent
        align="end"
        className={MENU_CLASS}
        // Tapping leaves no focus ring on the button once the menu closes.
        onCloseAutoFocus={(e) => e.preventDefault()}
      >
        <DropdownMenuLabel className="text-2xs font-normal text-muted-foreground">
          Environment
        </DropdownMenuLabel>
        {computers.map((c) => {
          const active = c.id === paired.id;
          const CIcon = c.cloud ? CloudIcon : Laptop;
          const note = active
            ? state === "connected"
              ? "In use"
              : state === "connecting"
                ? "Connecting…"
                : "Offline"
            : c.cloud
              ? "Cloud computer · wakes when you use it"
              : home?.id === c.id && homeOnline
                ? "Online"
                : "Computer";
          return (
            <DropdownMenuItem
              key={c.id}
              className="gap-2"
              onSelect={() => {
                if (active) return;
                // Picked by hand: stay there, even if the computer comes and goes.
                if (!c.cloud) stayedHomeAt = Date.now();
                switchComputer(c.id);
              }}
            >
              <CIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px]">{c.name}</span>
                <span className="block truncate text-2xs text-muted-foreground">{note}</span>
              </span>
              {active && <Check className="size-3.5 shrink-0" />}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="gap-2 text-xs" onSelect={() => openSettingsTab("mobile")}>
          <Settings2 className="size-3.5 text-muted-foreground" /> Manage computers
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Phone app: why there's no live connection, and what to do about it. Quiet while it retries. */
export function PhoneStatus() {
  const status = useRig((s) => s.status);
  const computers = useComputers((s) => s.computers);
  const paired = useComputers((s) => s.computers.find((c) => c.id === s.activeId));
  const problem = useComputers((s) => s.problem);
  const waking = useCloudWake((s) => s.waking);
  const clouds = cloudsOf(computers, paired?.id ?? null);
  const home = paired?.cloud ? computers.find((c) => c.id === paired.cloud?.from) : undefined;
  const homeOnline = useHomeOnline(paired?.cloud ? home : undefined);
  useEffect(() => useHomeState.setState({ homeOnline }), [homeOnline]);

  // Offline computer with a cloud computer set to take over: switch, every time it drops (unless
  // the user just chose to stay on the computer).
  useEffect(() => {
    if (!paired || paired.cloud || status !== "disconnected") return;
    if (Date.now() - stayedHomeAt < STAY_HOME_MS) return;
    const cloud = clouds.find((c) => c.cloud?.autoSwitch);
    if (!cloud) return;
    showToast(`${paired.name} is offline. Switched to ${cloud.name}.`, "info");
    switchComputer(cloud.id, true);
  }, [paired, status, clouds]);
  // Back home by itself once the computer is online again, but only if Rig moved here by itself
  // and nobody has worked here since. Someone working on the cloud computer stays on it; the
  // a toast says the computer is back and the header menu switches.
  const running = useRig((s) => Object.values(s.threads).some((t) => t.status === "running"));
  useEffect(() => {
    if (!homeOnline || !home || !paired?.cloud || status === "connecting") return;
    if (paired.cloud.autoSwitch && untouchedSinceAutoMove(paired.id) && !running) {
      showToast(`${home.name} is back. Switched to it.`, "info");
      switchComputer(home.id, false);
    } else if (!toldBack.has(paired.id)) {
      toldBack.add(paired.id);
      showToast(`${home.name} is back. You're still on ${paired.name}.`, "info");
    }
  }, [homeOnline, home, paired, status, running]);
  useEffect(() => {
    if (!homeOnline && paired) toldBack.delete(paired.id);
  }, [homeOnline, paired]);

  if (paired?.cloud) {
    const back = home && (
      <PillButton
        onClick={() => {
          // Chosen by hand while it may still be off: don't bounce straight back to the cloud.
          stayedHomeAt = Date.now();
          switchComputer(home.id);
        }}
      >
        Back to {home.name}
      </PillButton>
    );
    // Connected: the header already names the environment, so no pill.
    if (status === "connected") return null;
    const wake = (
      <PillButton onClick={() => wakeCloud(paired)}>
        <CloudIcon /> Wake
      </PillButton>
    );
    return (
      <StatusPill
        busy={status === "connecting" || (waking === paired.id && wakingNow(paired))}
        action={
          <>
            {wake}
            {back}
          </>
        }
      >
        <span title={problem ?? undefined}>
          {problem ?? `Waking ${paired.name}. This takes about a minute.`}
        </span>
      </StatusPill>
    );
  }
  if (status === "connected") return null;
  if (!paired)
    return (
      <StatusPill
        action={<PillButton onClick={() => openSettingsTab("mobile")}>Connect</PillButton>}
      >
        Not connected to a computer
      </StatusPill>
    );
  if (status === "connecting") return <StatusPill busy>Connecting to {paired.name}…</StatusPill>;
  const cloud = clouds[0];
  return (
    <StatusPill
      action={
        cloud ? (
          <PillButton onClick={() => switchComputer(cloud.id)}>
            <CloudIcon /> Use {clouds.length > 1 ? "a cloud computer" : cloud.name}
          </PillButton>
        ) : (
          <PillButton onClick={reconnect}>
            <RefreshCw /> Retry
          </PillButton>
        )
      }
    >
      <span title={problem ?? undefined}>{paired.name} is offline · showing saved threads</span>
    </StatusPill>
  );
}

/** Environments already told their computer is back (once each time it returns). */
const toldBack = new Set<string>();

/** When the user last went back to the computer by hand; the cloud waits a while after that. */
let stayedHomeAt = 0;
const STAY_HOME_MS = 5 * 60_000;

/** While on a cloud computer: whether its own computer is reachable again (checked each minute). */
function useHomeOnline(home: Computer | undefined): boolean {
  const [online, setOnline] = useState(false);
  const relay = home?.relay;
  useEffect(() => {
    setOnline(false);
    if (!relay) return;
    let socket: RelaySocket | null = null;
    const probe = () => {
      socket?.close();
      const s = new RelaySocket(relay.room, relay.secret);
      socket = s;
      s.onopen = () => {
        setOnline(true);
        s.close();
      };
      s.onwaiting = () => {
        setOnline(false);
        s.close();
      };
    };
    // Not at once: right after the computer drops, the relay can still count it as there for
    // about 45 s, which would bounce the phone straight back to a computer that's gone.
    let t: ReturnType<typeof setInterval> | undefined;
    const first = setTimeout(() => {
      probe();
      t = setInterval(probe, 60_000);
    }, 75_000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
      socket?.close();
    };
  }, [relay]);
  return online;
}
