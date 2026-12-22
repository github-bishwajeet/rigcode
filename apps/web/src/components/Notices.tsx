import { AlertTriangle, BarChart3, Bug, WifiOff, X } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Spinner } from "@/components/ui/spinner";
import { crashAskAvailable } from "@/lib/crash";
import { setSetting, useSettings } from "@/lib/settings";
import { usageCountsAvailable } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { useRig } from "@/store";

/**
 * Status notices float just below the title bar, centered over the content, instead of full-width
 * bars across the top of the window (those pushed the title bar down under the window buttons).
 */
export function NoticeStack({ children }: { children: ReactNode }) {
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-[60px] z-30 flex flex-col items-center gap-2 px-4 max-md:top-14"
      aria-live="polite"
    >
      {children}
    </div>
  );
}

/** A small pill: what's going on with the connection, and maybe one action. */
export function StatusPill({
  busy,
  icon,
  children,
  action,
}: {
  busy?: boolean;
  /** Shown when not busy. Defaults to the offline icon; null for none. */
  icon?: ReactNode;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div
      role="status"
      className="rig-notice pointer-events-auto flex max-w-full min-w-0 items-center gap-2 rounded-full border bg-popover/90 py-1 pr-1 pl-3 text-xs text-popover-foreground shadow-lg shadow-black/10 backdrop-blur-md"
    >
      {busy ? (
        <Spinner className="size-3.5 shrink-0 text-muted-foreground" />
      ) : icon === undefined ? (
        <WifiOff className="size-3.5 shrink-0 text-muted-foreground" />
      ) : (
        icon
      )}
      <span className={cn("min-w-0 truncate py-1", !action && "pr-2")}>{children}</span>
      {action}
    </div>
  );
}

/** The action inside a {@link StatusPill}. */
export function PillButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-6 shrink-0 items-center gap-1 rounded-full bg-foreground/[0.07] px-2.5 font-medium text-foreground transition-colors hover:bg-foreground/[0.12] focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none [&_svg]:size-3"
    >
      {children}
    </button>
  );
}

const DISMISSED = "rig.dismissedNotices";

function dismissed(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(DISMISSED) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

/**
 * Setup problems the server found ("git: not found — brew install git"). A card with the problem
 * and its fix; closing one hides it until the message changes.
 */
export function ServerWarnings({ warnings }: { warnings: string[] }) {
  const [hidden, setHidden] = useState(dismissed);
  const shown = warnings.filter((w) => !hidden.has(w));
  if (!shown.length) return null;
  const close = (w: string) => {
    const next = new Set(hidden).add(w);
    // Only remember messages the server still sends, so the list can't grow forever.
    const keep = [...next].filter((x) => warnings.includes(x));
    localStorage.setItem(DISMISSED, JSON.stringify(keep));
    setHidden(next);
  };
  return (
    <>
      {shown.map((w) => {
        const [head, fix] = w.split(" — ");
        const colon = (head ?? "").indexOf(": ");
        const title = colon > 0 ? head?.slice(0, colon) : null;
        const detail = colon > 0 ? head?.slice(colon + 2) : head;
        return (
          <div
            key={w}
            role="alert"
            className="rig-notice pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border bg-popover/95 p-3 text-popover-foreground shadow-lg shadow-black/10 backdrop-blur-md"
          >
            <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-lg bg-amber-500/12 text-amber-600 dark:text-amber-400">
              <AlertTriangle className="size-3.5" />
            </span>
            <div className="min-w-0 flex-1 text-xs leading-relaxed">
              {title && <div className="text-[13px] font-medium text-foreground">{title}</div>}
              <div className="text-muted-foreground">{detail}</div>
              {fix && (
                <code className="mt-1.5 block w-fit max-w-full truncate rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground/80">
                  {fix}
                </code>
              )}
            </div>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => close(w)}
              className="-mt-0.5 -mr-0.5 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <X className="size-3.5" />
            </button>
          </div>
        );
      })}
    </>
  );
}

/** Asks once whether Rig may send its daily anonymous usage count. Either answer hides it. */
export function UsageAsk() {
  const asked = useSettings((s) => s.usagePing !== null);
  // Not during first-run setup: only once someone has actually used Rig.
  const used = useRig((s) => Object.keys(s.threads).length > 0);
  if (!usageCountsAvailable || asked || !used) return null;
  return (
    <div
      role="dialog"
      aria-label="Share anonymous usage counts"
      className="rig-notice pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border bg-popover/95 p-3 text-popover-foreground shadow-lg shadow-black/10 backdrop-blur-md"
    >
      <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <BarChart3 className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 text-xs leading-relaxed">
        <div className="text-[13px] font-medium text-foreground">Help count Rig users?</div>
        <div className="text-muted-foreground">
          Once a day Rig would send a random id, its version, your OS and which agents are ready.
          Never paths, prompts, code or accounts. You can change this in Settings.
        </div>
        <div className="mt-2 flex gap-1.5">
          <button
            type="button"
            onClick={() => setSetting("usagePing", true)}
            className="h-6 rounded-md bg-primary px-2.5 font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            Share counts
          </button>
          <button
            type="button"
            onClick={() => setSetting("usagePing", false)}
            className="h-6 rounded-md px-2.5 font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            No thanks
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Asks once whether Rig may send crash reports. Shown only after the usage question is answered,
 * so the two never stack up.
 */
export function CrashAsk() {
  const ready = useSettings((s) => s.usagePing !== null && s.crashReports === null);
  const used = useRig((s) => Object.keys(s.threads).length > 0);
  if (!crashAskAvailable || !ready || !used) return null;
  return (
    <div
      role="dialog"
      aria-label="Send crash reports"
      className="rig-notice pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-xl border bg-popover/95 p-3 text-popover-foreground shadow-lg shadow-black/10 backdrop-blur-md"
    >
      <span className="mt-px flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
        <Bug className="size-3.5" />
      </span>
      <div className="min-w-0 flex-1 text-xs leading-relaxed">
        <div className="text-[13px] font-medium text-foreground">Send crash reports?</div>
        <div className="text-muted-foreground">
          When Rig itself hits an unexpected error, it would send the error and where in Rig's code
          it happened, with your paths, names and anything like a key removed. Never prompts, code
          or files. You can change this in Settings.
        </div>
        <div className="mt-2 flex gap-1.5">
          <button
            type="button"
            onClick={() => setSetting("crashReports", true)}
            className="h-6 rounded-md bg-primary px-2.5 font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            Send reports
          </button>
          <button
            type="button"
            onClick={() => setSetting("crashReports", false)}
            className="h-6 rounded-md px-2.5 font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            No thanks
          </button>
        </div>
      </div>
    </div>
  );
}
