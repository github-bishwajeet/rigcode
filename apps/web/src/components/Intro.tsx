import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { request } from "../lib/connection";
import { desktop, type RuntimeState } from "../lib/desktop";
import { showToast } from "../store";
import { BetaBadge } from "./BetaBadge";
import { Wordmark } from "./Wordmark";

const SEEN = "rig.introSeen";
const SEEN_VERSION = "rig.introVersion";

/** intro: welcome / post-update. install: loops while Claude downloads. outro: fades out after it. */
type Mode = "intro" | "install" | "outro";

/** Asks the server to look for Claude again, retrying while it's still connecting. */
async function refreshProviders() {
  for (let i = 0; i < 20; i++) {
    try {
      await request({ type: "providers.list", refresh: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** True on first launch, after an update, or when the URL has #intro. */
function shouldPlayIntro() {
  if (location.hash === "#intro") return true;
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return false;
  try {
    return localStorage.getItem(SEEN_VERSION) !== __RIG_VERSION__;
  } catch {
    return true;
  }
}

function markIntroSeen() {
  try {
    localStorage.setItem(SEEN, "1");
    localStorage.setItem(SEEN_VERSION, __RIG_VERSION__);
  } catch {
    // Storage can be blocked; the animation still plays this session.
  }
}

/**
 * Plays on first launch and again after each update: light runs around the window edge while the
 * Rig mark fades in, then it all fades away. Click or press a key to skip. Skipped with reduced
 * motion. When the desktop app is still downloading Claude (first launch, see
 * apps/desktop/src/runtime.ts), the light keeps circling with the progress below the mark until
 * it's done. Add #intro to the URL to see it again.
 */
export function Intro() {
  const [playIntro] = useState(shouldPlayIntro);
  // undefined until the desktop app answers, so the intro doesn't start and then switch.
  const [runtime, setRuntime] = useState<RuntimeState | null | undefined>(
    desktop?.runtime ? undefined : null,
  );
  const [mode, setMode] = useState<Mode | null>(null);
  const [hidden, setHidden] = useState(false);
  const wasInstalling = useRef(false);

  useEffect(() => {
    markIntroSeen();
    const api = desktop?.runtime;
    if (!api) return;
    void api.state().then(setRuntime);
    return api.onChange(setRuntime);
  }, []);

  const installing = !!runtime && runtime.status !== "ready";

  useEffect(() => {
    if (runtime === undefined) return;
    if (installing) {
      wasInstalling.current = true;
      if (!hidden) setMode("install");
      return;
    }
    if (wasInstalling.current) {
      wasInstalling.current = false;
      void refreshProviders();
      if (hidden) showToast("Claude is ready", "info");
      else setMode("outro");
      return;
    }
    setMode((m) => m ?? (playIntro ? "intro" : null));
  }, [runtime, installing, hidden, playIntro]);

  // The welcome and the fade out end by themselves.
  useEffect(() => {
    if (mode !== "intro" && mode !== "outro") return;
    const done = () => setMode(null);
    const timer = setTimeout(done, mode === "intro" ? 4300 : 800);
    window.addEventListener("keydown", done, { once: true });
    window.addEventListener("pointerdown", done, { once: true });
    return () => {
      clearTimeout(timer);
      window.removeEventListener("keydown", done);
      window.removeEventListener("pointerdown", done);
    };
  }, [mode]);

  if (!mode) return null;
  return (
    <div data-mode={mode} className="rig-intro fixed inset-0 z-[100] overflow-hidden">
      <div className="rig-intro-veil titlebar absolute inset-0 flex items-center justify-center bg-background">
        <div className="rig-intro-mark flex flex-col items-center gap-4">
          <img
            src={`${import.meta.env.BASE_URL}icon.svg`}
            alt=""
            className="size-20 drop-shadow-[0_8px_30px_rgba(34,211,238,0.25)]"
          />
          <span className="flex items-baseline gap-2">
            <Wordmark className="h-7 text-foreground" />
            <BetaBadge />
          </span>
          {mode !== "intro" && runtime && (
            <InstallStatus
              state={runtime}
              onHide={() => {
                setHidden(true);
                setMode(null);
              }}
            />
          )}
        </div>
      </div>
      <Beam />
    </div>
  );
}

const mb = (n: number) => `${Math.round(n / 1e6)} MB`;

function InstallStatus({ state, onHide }: { state: RuntimeState; onHide: () => void }) {
  if (state.status === "error")
    return (
      <div role="alert" className="mt-4 flex w-80 flex-col items-center gap-3 text-center">
        <p className="text-[13px] font-medium">Rig couldn't download Claude</p>
        <p className="text-xs text-muted-foreground">
          Check your internet connection and try again. Other agents work without it.
        </p>
        <div className="flex gap-2">
          <Button size="sm" onClick={() => void desktop?.runtime?.retry()}>
            Try again
          </Button>
          <Button size="sm" variant="ghost" onClick={onHide}>
            Continue without Claude
          </Button>
        </div>
      </div>
    );
  const pct =
    state.status === "downloading" && state.total
      ? Math.min(100, Math.round((state.received / state.total) * 100))
      : state.status === "installing" || state.status === "ready"
        ? 100
        : 0;
  return (
    <div aria-live="polite" className="mt-4 flex w-64 flex-col items-center gap-2.5 text-center">
      <p className="text-[13px] font-medium">Finishing setup</p>
      <p className="-mt-1.5 text-xs text-muted-foreground">
        Downloading Claude Code, a one time step
      </p>
      <Progress value={pct} className="h-0.5 bg-foreground/10" />
      <p className="text-2xs text-muted-foreground tabular-nums">
        {state.status === "downloading" && state.total
          ? `${pct}% · ${mb(state.received)} of ${mb(state.total)}`
          : state.status === "downloading"
            ? "Starting…"
            : "Checking and installing…"}
      </p>
      {state.status !== "ready" && (
        <Button size="xs" variant="ghost" className="mt-2 text-muted-foreground" onClick={onHide}>
          Use Rig while this finishes
        </Button>
      )}
    </div>
  );
}

/**
 * The light: dashes on the window's outline, all moving the same way at the same speed. A long
 * faint tail, a brighter middle and a short white head, with a blurred copy for the glow.
 * pathLength=1000, so dash lengths are fractions of the perimeter.
 */
function Beam() {
  // [dash length, color, width, opacity]; the head is drawn last, at the front of the tail.
  const layers: [number, string, number, number][] = [
    [260, "url(#rig-beam-tail)", 2.5, 0.8],
    [120, "url(#rig-beam-tail)", 3, 1],
    [18, "#ffffff", 2.5, 0.9],
  ];
  const rects = (glow: boolean) =>
    layers.map(([len, color, width, opacity]) => (
      <rect
        key={len}
        pathLength={1000}
        stroke={color}
        strokeWidth={glow ? width * 4 : width}
        strokeOpacity={glow ? opacity * 0.6 : opacity}
        // A leading gap pushes shorter dashes forward so they all end together: the head leads.
        strokeDasharray={`0 ${260 - len} ${len} 740`}
      />
    ));
  return (
    <svg
      className="rig-intro-beam pointer-events-none absolute inset-0 size-full"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="rig-beam-tail" x1="0" y1="0" x2="1" y2="1">
          {/* Each stop cycles through violet, cyan, green and red, a quarter turn apart. */}
          <stop offset="0" stopColor="#8b5cf6" className="rig-beam-stop" />
          <stop offset="0.33" stopColor="#22d3ee" className="rig-beam-stop [animation-delay:-3s]" />
          <stop offset="0.66" stopColor="#34d399" className="rig-beam-stop [animation-delay:-6s]" />
          <stop offset="1" stopColor="#f43f5e" className="rig-beam-stop [animation-delay:-9s]" />
        </linearGradient>
        <filter id="rig-beam-glow" x="-10%" y="-10%" width="120%" height="120%">
          <feGaussianBlur stdDeviation="6" />
        </filter>
      </defs>
      <g filter="url(#rig-beam-glow)">{rects(true)}</g>
      <g>{rects(false)}</g>
    </svg>
  );
}
