import { ArrowDownToLine, ArrowUp, ExternalLink, RotateCw } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Spinner } from "@/components/ui/spinner";
import { desktop, type UpdateState } from "../lib/desktop";
import { restartToUpdate } from "../lib/update";
import { useRig } from "../store";

/**
 * Sidebar footer: the Rig version, and the state of the background updater. Updates download
 * on their own; once one is ready, Restart applies it, or it goes in the next time Rig quits.
 */
export function UpdateCard() {
  const version = useRig((s) => s.server?.version);
  const [enabled, setEnabled] = useState(false);
  const [state, setState] = useState<UpdateState>({ status: "idle" });
  const [installing, setInstalling] = useState(false);

  useEffect(() => {
    const updates = desktop?.updates;
    if (!updates) return;
    void updates.state().then((s) => {
      setEnabled(s.enabled);
      setState(s.state);
    });
    return updates.onChange(setState);
  }, []);

  const install = async () => {
    setInstalling(true);
    if (!(await restartToUpdate(state.status === "ready" ? state.version : undefined)))
      setInstalling(false);
  };

  if (state.status === "downloading") {
    const pct = state.total ? Math.round((state.received / state.total) * 100) : 0;
    return (
      <div className="rounded-xl border bg-card/60 p-2.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
            <ArrowDownToLine className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-[12.5px] font-medium">Downloading update</p>
            <p className="truncate text-[11px] text-muted-foreground">Rig {state.version}</p>
          </div>
          <span className="text-[11px] tabular-nums text-muted-foreground">{pct}%</span>
        </div>
        <Progress value={pct} className="mt-2 h-1" />
      </div>
    );
  }

  if (state.status === "ready")
    return (
      <div className="rounded-xl border border-primary/20 bg-primary/[0.05] p-2.5">
        <div className="flex items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
            <ArrowUp className="size-3.5" />
          </span>
          <div className="min-w-0 flex-1 leading-tight">
            <p className="truncate text-[12.5px] font-medium">Update ready</p>
            <p className="mt-0.5 truncate text-[11px] text-muted-foreground">Rig {state.version}</p>
          </div>
        </div>
        <Button
          size="sm"
          className="mt-2.5 h-7 w-full text-xs"
          disabled={installing}
          onClick={() => void install()}
        >
          {installing ? <Spinner /> : <RotateCw />}
          Restart to update
        </Button>
        <p className="mt-1.5 text-center text-[10.5px] text-muted-foreground">
          Or it installs when you quit
        </p>
      </div>
    );

  if (state.status === "unsupported")
    return (
      <div className="space-y-2 rounded-lg border bg-card/60 p-2.5 text-xs">
        <p className="text-foreground/80">Rig {state.version} is available.</p>
        <p className="text-muted-foreground">{state.reason}.</p>
        <Button asChild size="xs" variant="outline" className="w-full">
          <a href={state.url} target="_blank" rel="noreferrer">
            Download <ExternalLink />
          </a>
        </Button>
      </div>
    );

  // Version label stays out of the sidebar; Settings still covers check-for-updates.
  return null;
}
