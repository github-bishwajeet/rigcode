import type { GitHubAppStatus } from "@rigcode/contracts";
import { Check, Copy, ExternalLink } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { request } from "../lib/connection";

/**
 * Settings → Integrations → GitHub App. Signing in to rig-code lets Rig open pull requests and
 * post reviews as rig-code[bot] on repos where the app is installed.
 */
export function GitHubAppCard() {
  const [status, setStatus] = useState<GitHubAppStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setStatus(await request<GitHubAppStatus>({ type: "githubApp.status" }));
    } catch {
      // An older Rig on this computer: nothing to show.
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // While a sign-in is waiting on GitHub, check back every few seconds.
  const pending = status?.pending;
  useEffect(() => {
    if (!pending || pending.error) return;
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, [pending, load]);

  const act = async (
    command: Parameters<typeof request>[0],
    after?: (s: GitHubAppStatus) => void,
  ) => {
    setBusy(true);
    try {
      const next = await request<GitHubAppStatus>(command);
      setStatus(next);
      after?.(next);
    } catch (e) {
      toast.error((e as Error).message);
    }
    setBusy(false);
  };

  const signIn = () =>
    act({ type: "githubApp.connect" }, (s) => {
      if (!s.pending) return;
      void navigator.clipboard?.writeText(s.pending.userCode).catch(() => {});
      window.open(s.pending.url, "_blank", "noopener");
    });

  if (!status) return null;
  const on = status.connected;

  return (
    <section>
      <h2 className="mb-2.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        GitHub App
      </h2>
      <div className="overflow-hidden rounded-xl border bg-card/60">
        <div className="flex items-center gap-3.5 px-4 py-3.5">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-foreground/8 text-foreground">
            <GitHubMark />
          </div>
          <div className="min-w-0 flex-1">
            <a
              href={`https://github.com/apps/${status.slug}`}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-[13px] font-medium underline-offset-2 hover:underline"
            >
              {status.slug}
              <ExternalLink className="size-3 text-muted-foreground/40" aria-hidden />
            </a>
            <p className="mt-0.5 text-xs leading-snug text-muted-foreground">
              {on
                ? `Signed in as ${status.login ?? "you"}. Pull requests and reviews from Rig are posted as ${status.slug}[bot] where the app is installed.`
                : `Open pull requests and post reviews as ${status.slug}[bot] instead of your own account.`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {on ? (
              <>
                <Button variant="ghost" size="sm" className="text-muted-foreground" asChild>
                  <a href={status.installUrl} target="_blank" rel="noreferrer">
                    Install on repos
                  </a>
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => void act({ type: "githubApp.disconnect" })}
                >
                  Sign out
                </Button>
              </>
            ) : (
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void signIn()}>
                {busy ? <Spinner className="size-3.5" /> : null}
                Sign in
              </Button>
            )}
          </div>
        </div>

        {pending && !on && (
          <div className="border-t bg-muted/25 px-4 py-3.5 text-xs text-muted-foreground">
            {pending.error ? (
              <span className="text-amber-500">{pending.error}</span>
            ) : (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span>Enter this code on GitHub:</span>
                <code className="rounded-md bg-background px-2 py-1 font-mono text-sm tracking-widest text-foreground">
                  {pending.userCode}
                </code>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard?.writeText(pending.userCode);
                    window.open(pending.url, "_blank", "noopener");
                  }}
                >
                  <Copy className="size-3.5" /> Copy and open GitHub
                </Button>
                <span className="flex items-center gap-1.5">
                  <Spinner className="size-3" /> Waiting for GitHub
                </span>
              </div>
            )}
          </div>
        )}

        <label className="flex cursor-pointer items-center gap-3 border-t px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium">Credit Rig in commits</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Commits made in Rig add a "Co-authored-by: {status.slug}[bot]" line, so GitHub shows
              Rig next to you and the agent. Works without signing in.
            </p>
          </div>
          <Switch
            checked={status.credit}
            disabled={busy}
            onCheckedChange={(v) => void act({ type: "githubApp.setCredit", on: v })}
          />
        </label>
        {on && (
          <div className="flex items-center gap-1.5 border-t px-4 py-2.5 text-xs text-muted-foreground">
            <Check className="size-3.5 text-emerald-500" />
            Agents use <code className="font-mono">rig-gh</code> to post, so it shows as{" "}
            {status.slug}[bot].
          </div>
        )}
      </div>
    </section>
  );
}

function GitHubMark() {
  return (
    <svg viewBox="0 0 16 16" className="size-4" fill="currentColor" aria-hidden>
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
    </svg>
  );
}
