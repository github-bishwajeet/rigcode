"use client";

import type { IssueTrackersStatus, SlackStatus } from "@rigcode/contracts";
import { Check, ExternalLink, KeyRound, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { request } from "../lib/connection";
import { GitHubAppCard } from "./GitHubAppCard";

type Busy =
  | "load"
  | "save-linear"
  | "save-jira"
  | "save-bitbucket"
  | "clear-linear"
  | "clear-jira"
  | "clear-bitbucket"
  | null;
type Editor = "linear" | "jira" | "bitbucket" | null;

/** Settings → Integrations — connection cards in the Agents style. */
export function IntegrationsSettings() {
  const [status, setStatus] = useState<IssueTrackersStatus | null>(null);
  const [busy, setBusy] = useState<Busy>("load");
  const [editor, setEditor] = useState<Editor>(null);
  const [linearKey, setLinearKey] = useState("");
  const [jiraBaseUrl, setJiraBaseUrl] = useState("");
  const [jiraEmail, setJiraEmail] = useState("");
  const [jiraToken, setJiraToken] = useState("");
  const [bbUser, setBbUser] = useState("");
  const [bbToken, setBbToken] = useState("");

  const refresh = useCallback(async () => {
    const next = await request<IssueTrackersStatus>({ type: "issues.status" });
    setStatus(next);
    return next;
  }, []);

  useEffect(() => {
    void (async () => {
      setBusy("load");
      try {
        await refresh();
      } catch (e) {
        toast.error((e as Error).message || "Couldn't load issue trackers");
      } finally {
        setBusy(null);
      }
    })();
  }, [refresh]);

  const openLinear = () => {
    setLinearKey("");
    setEditor("linear");
  };

  const openJira = () => {
    setJiraBaseUrl(status?.jiraBaseUrl ?? "");
    setJiraEmail(status?.jiraEmail ?? "");
    setJiraToken("");
    setEditor("jira");
  };

  const openBitbucket = () => {
    setBbUser(status?.bitbucketUser ?? "");
    setBbToken("");
    setEditor("bitbucket");
  };

  const closeEditor = () => setEditor(null);

  const saveLinear = async () => {
    if (!linearKey.trim()) {
      toast.error("Paste a Linear API key first");
      return;
    }
    setBusy("save-linear");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        linearApiKey: linearKey.trim(),
      });
      setStatus(next);
      setLinearKey("");
      setEditor(null);
      toast.success("Linear connected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const clearLinear = async () => {
    setBusy("clear-linear");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        linearApiKey: null,
      });
      setStatus(next);
      setEditor(null);
      toast.success("Linear disconnected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveJira = async () => {
    const url = jiraBaseUrl.trim();
    const email = jiraEmail.trim();
    const token = jiraToken.trim();
    if (!url || !email || (!token && !status?.jiraApiTokenPreview)) {
      toast.error("Add site URL, email, and API token");
      return;
    }
    setBusy("save-jira");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        jiraBaseUrl: url,
        jiraEmail: email,
        ...(token ? { jiraApiToken: token } : {}),
      });
      setStatus(next);
      setJiraToken("");
      setEditor(null);
      toast.success("Jira connected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const clearJira = async () => {
    setBusy("clear-jira");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        jiraBaseUrl: null,
        jiraEmail: null,
        jiraApiToken: null,
      });
      setStatus(next);
      setJiraBaseUrl("");
      setJiraEmail("");
      setJiraToken("");
      setEditor(null);
      toast.success("Jira disconnected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const saveBitbucket = async () => {
    const user = bbUser.trim();
    const token = bbToken.trim();
    if (!user || (!token && !status?.bitbucketApiTokenPreview)) {
      toast.error("Add your email and an API token");
      return;
    }
    setBusy("save-bitbucket");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        bitbucketUser: user,
        ...(token ? { bitbucketApiToken: token } : {}),
      });
      setStatus(next);
      setBbToken("");
      setEditor(null);
      toast.success("Bitbucket connected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const clearBitbucket = async () => {
    setBusy("clear-bitbucket");
    try {
      const next = await request<IssueTrackersStatus>({
        type: "issues.configure",
        bitbucketUser: null,
        bitbucketApiToken: null,
      });
      setStatus(next);
      setBbUser("");
      setBbToken("");
      setEditor(null);
      toast.success("Bitbucket disconnected");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (busy === "load" && !status) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-muted-foreground">
        <Spinner /> Looking for saved credentials…
      </div>
    );
  }

  const linearOn = Boolean(status?.linear.configured);
  const jiraOn = Boolean(status?.jira.configured);
  const bbOn = Boolean(status?.bitbucket?.configured);

  return (
    <div className="space-y-8">
      <p className="max-w-md text-[13px] leading-relaxed text-muted-foreground">
        Pull issues into Rig from your tracker. GitHub remotes still go through{" "}
        <span className="font-medium text-foreground/80">gh</span> first; Linear and Jira cover
        everything else.
      </p>

      <GitHubAppCard />

      <section>
        <h2 className="mb-2.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Trackers
        </h2>
        <ul className="divide-y overflow-hidden rounded-xl border bg-card/60">
          <li className="list-none">
            <TrackerHeader
              mark={<LinearMark />}
              markClass="bg-[#5E6AD2]/12 text-[#5E6AD2] dark:bg-[#5E6AD2]/20 dark:text-[#8B93E8]"
              name="Linear"
              href="https://linear.app/settings/api"
              blurb={
                linearOn && status?.linearApiKeyPreview
                  ? `Key ${status.linearApiKeyPreview}${status.linear.source === "env" ? " · env" : ""}`
                  : "Roadmap and issues when the repo isn’t on GitHub"
              }
              ready={linearOn}
              busy={busy !== null}
              editing={editor === "linear"}
              onConnect={openLinear}
              onReplace={openLinear}
              onDisconnect={() => void clearLinear()}
              disconnectBusy={busy === "clear-linear"}
            />
            {editor === "linear" ? (
              <EditorPanel onCancel={closeEditor}>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <div className="relative min-w-0 flex-1">
                    <KeyRound className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
                    <Input
                      type="password"
                      autoFocus
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="lin_api_…"
                      value={linearKey}
                      onChange={(e) => setLinearKey(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void saveLinear();
                        if (e.key === "Escape") closeEditor();
                      }}
                      className="pl-8 font-mono text-xs"
                    />
                  </div>
                  <Button
                    size="sm"
                    disabled={busy !== null || !linearKey.trim()}
                    onClick={() => void saveLinear()}
                  >
                    {busy === "save-linear" ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      <Check className="size-3.5" />
                    )}
                    Connect
                  </Button>
                </div>
                <p className="mt-2 text-2xs text-muted-foreground">
                  Create a personal API key in Linear → Settings → API. Stored only on this Mac.
                </p>
              </EditorPanel>
            ) : null}
          </li>

          <li className="list-none">
            <TrackerHeader
              mark={<JiraMark />}
              markClass="bg-[#2684FF]/12 text-[#2684FF] dark:bg-[#2684FF]/20 dark:text-[#7EB6FF]"
              name="Jira"
              href="https://id.atlassian.com/manage-profile/security/api-tokens"
              blurb={
                jiraOn
                  ? [
                      status?.jiraBaseUrl?.replace(/^https?:\/\//, ""),
                      status?.jiraEmail,
                      status?.jira.source === "env" ? "env" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : "Atlassian Cloud — your issues by status, from the right rail"
              }
              ready={jiraOn}
              busy={busy !== null}
              editing={editor === "jira"}
              onConnect={openJira}
              onReplace={openJira}
              onDisconnect={() => void clearJira()}
              disconnectBusy={busy === "clear-jira"}
            />
            {editor === "jira" ? (
              <EditorPanel onCancel={closeEditor}>
                <div className="grid gap-2">
                  <Input
                    type="url"
                    autoFocus
                    autoComplete="off"
                    placeholder="https://your-site.atlassian.net"
                    value={jiraBaseUrl}
                    onChange={(e) => setJiraBaseUrl(e.target.value)}
                    className="text-xs"
                  />
                  <Input
                    type="email"
                    autoComplete="off"
                    placeholder="you@company.com"
                    value={jiraEmail}
                    onChange={(e) => setJiraEmail(e.target.value)}
                    className="text-xs"
                  />
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="relative min-w-0 flex-1">
                      <KeyRound className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
                      <Input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          status?.jiraApiTokenPreview ? "Replace API token…" : "API token"
                        }
                        value={jiraToken}
                        onChange={(e) => setJiraToken(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveJira();
                          if (e.key === "Escape") closeEditor();
                        }}
                        className="pl-8 font-mono text-xs"
                      />
                    </div>
                    <Button size="sm" disabled={busy !== null} onClick={() => void saveJira()}>
                      {busy === "save-jira" ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <Check className="size-3.5" />
                      )}
                      Connect
                    </Button>
                  </div>
                </div>
                <p className="mt-2 text-2xs text-muted-foreground">
                  Use an Atlassian API token for your account. Stored only on this Mac.
                </p>
              </EditorPanel>
            ) : null}
          </li>
        </ul>
      </section>

      <section>
        <h2 className="mb-2.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Code hosts
        </h2>
        <ul className="divide-y overflow-hidden rounded-xl border bg-card/60">
          <li className="list-none">
            <TrackerHeader
              mark={<BitbucketMark />}
              markClass="bg-[#2684FF]/12 text-[#2684FF] dark:bg-[#2684FF]/20 dark:text-[#7EB6FF]"
              name="Bitbucket"
              href="https://id.atlassian.com/manage-profile/security/api-tokens"
              blurb={
                bbOn
                  ? [status?.bitbucketUser, status?.bitbucket.source === "env" ? "env" : null]
                      .filter(Boolean)
                      .join(" · ")
                  : "Pull requests and leftover branches for Bitbucket Cloud repos"
              }
              ready={bbOn}
              busy={busy !== null}
              editing={editor === "bitbucket"}
              onConnect={openBitbucket}
              onReplace={openBitbucket}
              onDisconnect={() => void clearBitbucket()}
              disconnectBusy={busy === "clear-bitbucket"}
            />
            {editor === "bitbucket" ? (
              <EditorPanel onCancel={closeEditor}>
                <div className="grid gap-2">
                  <Input
                    type="email"
                    autoFocus
                    autoComplete="off"
                    placeholder="you@company.com"
                    value={bbUser}
                    onChange={(e) => setBbUser(e.target.value)}
                    className="text-xs"
                  />
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="relative min-w-0 flex-1">
                      <KeyRound className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
                      <Input
                        type="password"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder={
                          status?.bitbucketApiTokenPreview ? "Replace API token…" : "API token"
                        }
                        value={bbToken}
                        onChange={(e) => setBbToken(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void saveBitbucket();
                          if (e.key === "Escape") closeEditor();
                        }}
                        className="pl-8 font-mono text-xs"
                      />
                    </div>
                    <Button size="sm" disabled={busy !== null} onClick={() => void saveBitbucket()}>
                      {busy === "save-bitbucket" ? (
                        <Spinner className="size-3.5" />
                      ) : (
                        <Check className="size-3.5" />
                      )}
                      Connect
                    </Button>
                  </div>
                </div>
                <p className="mt-2 text-2xs text-muted-foreground">
                  Create an Atlassian API token with Bitbucket scopes for account, repository and
                  pull request (read and write). An older username and app password also works.
                  Stored only on this Mac.
                </p>
              </EditorPanel>
            ) : null}
          </li>
        </ul>
        <p className="mt-2 text-2xs text-muted-foreground">
          GitHub and GitLab use the gh and glab command line tools you're signed in to.
        </p>
      </section>

      <section>
        <h2 className="mb-2.5 text-xs font-medium tracking-wide text-muted-foreground uppercase">
          Chat
        </h2>
        <ul className="divide-y overflow-hidden rounded-xl border bg-card/60">
          <SlackCard />
        </ul>
      </section>

      <PriorityStrip linear={linearOn} jira={jiraOn} />
    </div>
  );
}

/** Slack with the user's own token, from a Slack app made from Rig's manifest. */
function SlackCard() {
  const [status, setStatus] = useState<SlackStatus | null>(null);
  const [editing, setEditing] = useState(false);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);

  useEffect(() => {
    request<SlackStatus>({ type: "slack.status" })
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  const save = async () => {
    setBusy("save");
    try {
      const next = await request<SlackStatus>({ type: "slack.connect", token: token.trim() });
      setStatus(next);
      setEditing(false);
      setToken("");
      toast.success(`Slack connected: ${next.team} as ${next.user}`);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    setBusy("remove");
    try {
      setStatus(await request<SlackStatus>({ type: "slack.disconnect" }));
      toast.success("Slack removed from this computer");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const on = Boolean(status?.configured);
  return (
    <li className="list-none">
      <TrackerHeader
        mark={<SlackMark />}
        markClass="bg-[#4A154B]/10 text-[#4A154B] dark:bg-[#E01E5A]/15 dark:text-[#ECB22E]"
        name="Slack"
        href={status?.url ?? "https://api.slack.com/apps"}
        blurb={
          on
            ? `${status?.team} as ${status?.user}`
            : "Read channels and DMs, search, and post, from the Slack icon in a thread"
        }
        ready={on}
        busy={busy !== null}
        editing={editing}
        onConnect={() => setEditing(true)}
        onReplace={() => setEditing(true)}
        onDisconnect={() => void remove()}
        disconnectBusy={busy === "remove"}
      />
      {editing ? (
        <EditorPanel onCancel={() => setEditing(false)}>
          <ol className="mb-3 list-decimal space-y-1.5 pl-4 text-xs text-muted-foreground">
            <li>
              <a
                href={status?.manifestUrl ?? "https://api.slack.com/apps?new_app=1"}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-foreground underline underline-offset-2"
              >
                Create Rig's Slack app
              </a>{" "}
              (the permissions are filled in), pick your workspace, then Create.
            </li>
            <li>
              Open <span className="text-foreground">OAuth &amp; Permissions</span> and click{" "}
              <span className="text-foreground">Install to Workspace</span>.
            </li>
            <li>
              Copy the <span className="text-foreground">User OAuth Token</span> (xoxp-…) and paste
              it here.
            </li>
          </ol>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative min-w-0 flex-1">
              <KeyRound className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground/60" />
              <Input
                type="password"
                autoFocus
                autoComplete="off"
                spellCheck={false}
                placeholder="xoxp-…"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && token.trim()) void save();
                  if (e.key === "Escape") setEditing(false);
                }}
                className="pl-8 font-mono text-xs"
              />
            </div>
            <Button size="sm" disabled={busy !== null || !token.trim()} onClick={() => void save()}>
              {busy === "save" ? <Spinner className="size-3.5" /> : <Check className="size-3.5" />}
              Connect
            </Button>
          </div>
          <p className="mt-2 text-2xs text-muted-foreground">
            The app is yours, in your workspace; Rig acts as you. The token is stored only on this
            computer and only sent to Slack.
          </p>
        </EditorPanel>
      ) : on && status?.canReadFiles === false ? (
        <p className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/8 px-3 py-2 text-xs text-muted-foreground">
          To preview Slack files in Rig, add the{" "}
          <span className="font-mono text-foreground">files:read</span> user scope to your Rig app
          under <span className="text-foreground">OAuth &amp; Permissions</span>, reinstall it, and
          connect again with the new token.
        </p>
      ) : null}
    </li>
  );
}

function SlackMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden fill="currentColor">
      <path d="M6.2 15.2a2 2 0 1 1-2-2h2v2Zm1 0a2 2 0 1 1 4 0v5a2 2 0 1 1-4 0v-5Zm2-8.2a2 2 0 1 1 2-2v2h-2Zm0 1a2 2 0 1 1 0 4h-5a2 2 0 1 1 0-4h5Zm8.2 2a2 2 0 1 1 2 2h-2v-2Zm-1 0a2 2 0 1 1-4 0v-5a2 2 0 1 1 4 0v5Zm-2 8.2a2 2 0 1 1-2 2v-2h2Zm0-1a2 2 0 1 1 0-4h5a2 2 0 1 1 0 4h-5Z" />
    </svg>
  );
}

function TrackerHeader(props: {
  mark: ReactNode;
  markClass: string;
  name: string;
  href: string;
  blurb: string;
  ready: boolean;
  busy: boolean;
  editing: boolean;
  onConnect: () => void;
  onReplace: () => void;
  onDisconnect: () => void;
  disconnectBusy: boolean;
}) {
  return (
    <div className="flex items-center gap-3.5 px-4 py-3.5">
      <a
        href={props.href}
        target="_blank"
        rel="noreferrer"
        className={cn(
          "flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors",
          props.markClass,
        )}
        aria-label={`${props.name} API settings`}
      >
        {props.mark}
      </a>

      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-2">
          <a
            href={props.href}
            target="_blank"
            rel="noreferrer"
            className="truncate text-[13px] font-medium text-foreground underline-offset-2 hover:underline"
          >
            {props.name}
          </a>
          <ExternalLink className="size-3 shrink-0 text-muted-foreground/40" aria-hidden />
        </div>
        <p
          className="mt-0.5 truncate text-xs leading-snug text-muted-foreground"
          title={props.blurb}
        >
          {props.blurb}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {props.editing ? null : props.ready ? (
          <>
            <StatusPill>Connected</StatusPill>
            <Button
              variant="ghost"
              size="sm"
              disabled={props.busy}
              className="text-muted-foreground"
              onClick={props.onReplace}
            >
              Replace
            </Button>
            <Button variant="outline" size="sm" disabled={props.busy} onClick={props.onDisconnect}>
              {props.disconnectBusy ? <Spinner className="size-3.5" /> : null}
              Remove
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" disabled={props.busy} onClick={props.onConnect}>
            Connect
          </Button>
        )}
      </div>
    </div>
  );
}

function EditorPanel({ children, onCancel }: { children: ReactNode; onCancel: () => void }) {
  return (
    <div className="border-t bg-muted/25 px-4 py-3.5">
      <div className="mb-2.5 flex items-center justify-between gap-3">
        <span className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
          Credentials
        </span>
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          aria-label="Cancel"
        >
          <X className="size-3.5" />
        </button>
      </div>
      {children}
    </div>
  );
}

function PriorityStrip({ linear, jira }: { linear: boolean; jira: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-2xs text-muted-foreground">
      <span className="font-medium tracking-wide uppercase">Lookup order</span>
      <span className="text-muted-foreground/40">·</span>
      <Chip on>GitHub</Chip>
      <Arrow />
      <Chip on={linear}>Linear</Chip>
      <Arrow />
      <Chip on={jira}>Jira</Chip>
    </div>
  );
}

function Chip({ children, on }: { children: ReactNode; on?: boolean }) {
  return (
    <span
      className={cn(
        "rounded-md px-1.5 py-0.5 font-medium",
        on
          ? "bg-foreground/6 text-foreground/80"
          : "bg-transparent text-muted-foreground/55 line-through decoration-muted-foreground/30",
      )}
    >
      {children}
    </span>
  );
}

function Arrow() {
  return <span className="text-muted-foreground/35">→</span>;
}

function StatusPill({ children }: { tone?: "ready"; children: ReactNode }) {
  return (
    <span className="text-2xs font-medium tracking-wide text-emerald-600 dark:text-emerald-300 dark:[text-shadow:0_0_10px_rgb(52_211_153/70%),0_0_22px_rgb(52_211_153/35%)]">
      {children}
    </span>
  );
}

/** Simplified Linear mark (geometric). */
function LinearMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden fill="currentColor">
      <path d="M2.25 12a9.75 9.75 0 0 0 9.75 9.75A9.75 9.75 0 0 0 21.75 12 9.75 9.75 0 0 0 12 2.25 9.75 9.75 0 0 0 2.25 12Zm3.86 4.64A7.24 7.24 0 0 1 12 4.76v7.24L6.11 16.64Z" />
    </svg>
  );
}

/** Simplified Bitbucket mark. */
function BitbucketMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden fill="currentColor">
      <path d="M1.55 2.98A.86.86 0 0 0 .7 3.7l2.9 16.56a1.16 1.16 0 0 0 1.14.96h14.78a.86.86 0 0 0 .86-.72l2.9-16.8a.86.86 0 0 0-.85-1.02H1.55Zm13.7 11.6H8.8l-.9-4.72h8.2l-.85 4.72Z" />
    </svg>
  );
}

/** Simplified Jira mark. */
function JiraMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4" aria-hidden fill="currentColor">
      <path d="M11.53 2H3.47a.47.47 0 0 0-.33.8l8.06 8.06c.18.18.47.05.47-.2V2.47A.47.47 0 0 0 11.53 2Zm9.33 9.13-8.06-8.06a.47.47 0 0 0-.8.33v8.06c0 .26.13.39.2.47l8.06 8.06c.27.27.73.08.73-.33v-8.06a.47.47 0 0 0-.13-.47ZM12.47 22h8.06a.47.47 0 0 0 .33-.8l-8.06-8.06a.47.47 0 0 0-.47.2v8.19c0 .26.21.47.47.47Z" />
    </svg>
  );
}
