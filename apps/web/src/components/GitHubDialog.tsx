import type {
  GitHubBranchDeleteResult,
  GitHubBranchItem,
  GitHubMergeMethod,
  GitHubOverview,
  GitHubPrActionResult,
  GitHubPrItem,
  GitHubRepoChoice,
  GitHubSetup,
  HostedForge,
  IssuesListResult,
  PrPreviewLink,
  PrPreviews,
  ReviewRequestsResult,
} from "@rigcode/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  CircleDotIcon,
  CopyIcon,
  ExternalLinkIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestClosedIcon,
  GitPullRequestIcon,
  GlobeIcon,
  LayersIcon,
  RefreshCwIcon,
  SparklesIcon,
  Trash2Icon,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { request } from "../lib/connection";
import { prefillComposer } from "../lib/shortcuts";
import { confirmAction } from "./confirm";
import { aiReview } from "./ReviewRequests";

type Tab = "open" | "stale" | "old" | "issues" | "review";

type RepoRef = { owner: string; repo: string };
/** The repo picked in the window's switcher (GitHub only); undefined is the project's own. */
const PickedRepo = createContext<RepoRef | undefined>(undefined);
/** Preview deployment links of the open pull requests, by number (GitHub only). */
const Previews = createContext<Map<number, PrPreviews>>(new Map());

const MINE_KEY = "rig.github.onlyMine";
/** GitHub can't find the project's repo (renamed, deleted, or never pushed). */
const MISSING_REPO =
  /Could not resolve to a Repository|didn't return this repository|None of the GitHub accounts/i;
const METHOD_LABEL: Record<GitHubMergeMethod, string> = {
  squash: "Squash",
  merge: "Merge commit",
  rebase: "Rebase",
  fast_forward: "Fast forward",
};

/** Wording and links that differ between hosts. */
type Host = {
  name: string;
  /** "pull request" or "merge request". */
  noun: string;
  /** Short form for buttons and toasts. */
  short: string;
  /** Prefix before the number: # or !. */
  sign: string;
  close: string;
  closed: string;
  branchUrl: (repoUrl: string, branch: string) => string;
  restore: string;
};

const seg = (b: string) => b.split("/").map(encodeURIComponent).join("/");
const HOSTS: Record<HostedForge, Host> = {
  github: {
    name: "GitHub",
    noun: "pull request",
    short: "PR",
    sign: "#",
    close: "Close",
    closed: "Closed",
    branchUrl: (u, b) => `${u}/tree/${seg(b)}`,
    restore: "GitHub can restore a deleted branch from its pull request page.",
  },
  gitlab: {
    name: "GitLab",
    noun: "merge request",
    short: "MR",
    sign: "!",
    close: "Close",
    closed: "Closed",
    branchUrl: (u, b) => `${u}/-/tree/${seg(b)}`,
    restore: "GitLab can't bring a deleted branch back, but its commits stay in merged history.",
  },
  bitbucket: {
    name: "Bitbucket",
    noun: "pull request",
    short: "PR",
    sign: "#",
    close: "Decline",
    closed: "Declined",
    branchUrl: (u, b) => `${u}/branch/${seg(b)}`,
    restore: "Bitbucket can't bring a deleted branch back, but its commits stay in merged history.",
  },
};

function ago(iso: string | null): string {
  if (!iso) return "";
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (sec < 3600) return `${Math.max(1, Math.round(sec / 60))}m ago`;
  const hr = Math.round(sec / 3600);
  if (hr < 48) return `${hr}h ago`;
  const day = Math.round(hr / 24);
  if (day < 60) return `${day}d ago`;
  return new Date(iso).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function errText(e: unknown) {
  return (e as Error).message || "Something went wrong";
}

/**
 * Repo housekeeping on GitHub, GitLab or Bitbucket: your open and stale pull (merge) requests,
 * and branches left over from merged or closed ones, with merge, close and delete right here.
 */
export function GitHubDialog({
  projectId,
  open,
  onOpenChange,
  forge = "github",
  mark,
}: {
  projectId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  forge?: HostedForge;
  mark?: ReactNode;
}) {
  const host = HOSTS[forge];
  const [data, setData] = useState<GitHubOverview | null>(null);
  /** GitHub only: signed-in accounts, and whether the project is on GitHub at all. */
  const [setup, setSetup] = useState<GitHubSetup | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tab, setTab] = useState<Tab>("open");
  const [picked, setPicked] = useState<RepoRef | undefined>(undefined);
  /** The account picked in the window: the repo list shows its repos. */
  const [browseAs, setBrowseAs] = useState<string | undefined>(undefined);
  const repoArg = forge === "github" ? picked : undefined;
  const [onlyMine, setOnlyMine] = useState(() => {
    try {
      return localStorage.getItem(MINE_KEY) !== "0";
    } catch {
      return true;
    }
  });

  const [previews, setPreviews] = useState<Map<number, PrPreviews>>(new Map());
  // Preview links come from bot comments, so they load after the list, not with it.
  useEffect(() => {
    setPreviews(new Map());
    if (!data || forge !== "github") return;
    const numbers = [...data.open, ...data.stale].map((p) => p.number).slice(0, 60);
    if (!numbers.length) return;
    let live = true;
    request<PrPreviews[]>({ type: "github.previews", projectId, repo: repoArg, numbers })
      .then((list) => {
        if (live) setPreviews(new Map(list.map((p) => [p.number, p])));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [data, forge, projectId, repoArg]);

  /** Whether this window already moved off a project repo GitHub couldn't find. */
  const movedOff = useRef(false);
  const [projectMissing, setProjectMissing] = useState(false);

  /** The account's most recently pushed repo (rig-cloud, Rig's own snapshot repo, never). */
  const newestRepo = useCallback(
    async (login: string | undefined, allowProject: boolean) => {
      const repos = await request<GitHubRepoChoice[]>({
        type: "github.repos",
        projectId,
        account: login,
      });
      return repos
        .filter((r) => (r.project ? allowProject : r.repo !== "rig-cloud"))
        .sort((a, b) => Date.parse(b.pushedAt ?? "0") - Date.parse(a.pushedAt ?? "0"))[0];
    },
    [projectId],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    let s: GitHubSetup | null = null;
    try {
      if (forge === "github") {
        s = await request<GitHubSetup>({ type: "github.setup", projectId, repo: repoArg });
        setSetup(s);
        if (!s.repo || !s.ghInstalled || !s.accounts.length) {
          setData(null);
          return;
        }
      }
      const o = await request<GitHubOverview>({
        type: "github.overview",
        projectId,
        forge,
        repo: repoArg,
      });
      setData(o);
      // The overview may have found the repo with another account; show the one it used.
      if (forge === "github")
        setSetup((s) =>
          s && o.viewer && s.account !== o.viewer ? { ...s, account: o.viewer } : s,
        );
    } catch (e) {
      const msg = errText(e);
      // The project's repo isn't on GitHub (any more): open the account's newest one instead.
      if (
        forge === "github" &&
        !repoArg &&
        s?.repo &&
        !movedOff.current &&
        MISSING_REPO.test(msg)
      ) {
        movedOff.current = true;
        setProjectMissing(true);
        const login = s.account ?? undefined;
        const next = await newestRepo(login, false).catch(() => undefined);
        if (next) {
          toast.message(`GitHub can't find ${s.repo.owner}/${s.repo.repo}`, {
            description: `Showing ${next.owner}/${next.repo}, the most recently updated repo instead.`,
          });
          setBrowseAs(login);
          setData(null);
          setPicked({ owner: next.owner, repo: next.repo });
          return;
        }
      }
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [projectId, forge, repoArg, newestRepo]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const switchRepo = (r: RepoRef | undefined) => {
    setData(null);
    setTab((t) => (t === "issues" || t === "review" ? t : "open"));
    setPicked(r);
  };

  /**
   * Another account: list what it can see and open its most recently pushed repo (this project's
   * when that's the newest), using that account for it from now on.
   */
  const pickAccount = async (login: string) => {
    if (!setup || login === setup.account) return;
    setData(null);
    setLoading(true);
    setError(null);
    try {
      const newest = await newestRepo(login, true);
      if (!newest) {
        toast.message(`@${login} has no repositories yet`);
        setLoading(false);
        void load();
        return;
      }
      const ref = newest.project ? undefined : { owner: newest.owner, repo: newest.repo };
      setSetup(
        await request<GitHubSetup>({ type: "github.setAccount", projectId, login, repo: ref }),
      );
      setBrowseAs(login);
      const same = ref?.owner === picked?.owner && ref?.repo === picked?.repo;
      setTab((t) => (t === "issues" || t === "review" ? t : "open"));
      setPicked(ref);
      if (same) await load();
    } catch (e) {
      setError(errText(e));
      setLoading(false);
    }
  };
  const notOnGithub = forge === "github" && setup !== null && !setup.repo;
  const noGh =
    forge === "github" && setup !== null && (!setup.ghInstalled || !setup.accounts.length);

  const toggleMine = (v: boolean) => {
    setOnlyMine(v);
    try {
      localStorage.setItem(MINE_KEY, v ? "1" : "0");
    } catch {}
  };

  const lists = useMemo(() => {
    if (!data) return null;
    const me = data.viewer;
    const prMine = (p: GitHubPrItem) => !onlyMine || p.author === me;
    const branchMine = (b: GitHubBranchItem) =>
      !onlyMine || (b.pr ? b.pr.author === me : b.author === me);
    return {
      open: data.open.filter(prMine),
      stale: data.stale.filter(prMine),
      // Leftovers from merged and closed pull requests are old branches too.
      old: [...data.merged, ...data.closed, ...data.old].filter(branchMine),
    };
  }, [data, onlyMine]);

  /** Pull requests waiting for your review, on any repo: counted for the tab before it's opened. */
  const [reviewCount, setReviewCount] = useState<number | null>(null);
  useEffect(() => {
    if (!open || forge !== "github") return;
    let live = true;
    request<ReviewRequestsResult>({ type: "github.reviewRequests" })
      .then((r) => live && setReviewCount(r.requests.length))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, forge]);

  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: "open", label: "Open", count: lists?.open.length },
    { id: "stale", label: "Stale", count: lists?.stale.length },
    { id: "old", label: "Old branches", count: lists?.old.length },
    ...(forge === "github"
      ? [
          { id: "review" as const, label: "Review PRs", count: reviewCount ?? undefined },
          { id: "issues" as const, label: "Issues" },
        ]
      : []),
  ];

  return (
    <PickedRepo.Provider value={repoArg}>
      <Previews.Provider value={previews}>
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent className="flex h-[min(40rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
            <DialogHeader className="gap-1 border-b px-5 pt-4 pb-3 pr-12">
              <DialogTitle className="flex min-w-0 items-center gap-2 text-base">
                {mark ?? <GitHubMark className="size-4" />}
                {forge === "github" && setup?.ghInstalled && setup.accounts.length > 0 ? (
                  <RepoPicker
                    projectId={projectId}
                    account={browseAs}
                    current={setup.repo}
                    switched={Boolean(setup.switched) && !projectMissing}
                    onPick={(r) => {
                      if (!r) setBrowseAs(undefined);
                      switchRepo(r);
                    }}
                  />
                ) : data ? (
                  <a
                    href={data.repo.url}
                    target="_blank"
                    rel="noreferrer"
                    className="truncate hover:underline"
                  >
                    {data.repo.owner}/{data.repo.repo}
                  </a>
                ) : (
                  host.name
                )}
              </DialogTitle>
              <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                {setup && setup.accounts.length > 0 ? (
                  <AccountPicker
                    setup={setup}
                    readOnly={data ? !data.canWrite : false}
                    disabled={loading}
                    onPick={(login) => void pickAccount(login)}
                  />
                ) : (
                  <span>
                    {data
                      ? `Signed in as @${data.viewer}${data.canWrite ? "" : ", read only on this repo"}`
                      : `${host.noun[0]?.toUpperCase()}${host.noun.slice(1)}s and leftover branches`}
                  </span>
                )}
                <span
                  className={cn(
                    "ml-auto flex items-center gap-3",
                    (notOnGithub || noGh) && "hidden",
                  )}
                >
                  <label className="flex cursor-pointer items-center gap-1.5 text-foreground/80">
                    <Switch checked={onlyMine} onCheckedChange={toggleMine} />
                    Only mine
                  </label>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="Refresh"
                    disabled={loading}
                    onClick={() => void load()}
                  >
                    <RefreshCwIcon className={cn(loading && "animate-spin")} />
                  </Button>
                </span>
              </DialogDescription>
            </DialogHeader>

            {noGh ? (
              <Centered>
                <p className="max-w-sm text-center">
                  {setup?.ghInstalled
                    ? "Sign in to GitHub once in a terminal with: gh auth login"
                    : "Install the GitHub CLI (gh) and sign in with gh auth login to use GitHub from Rig."}
                </p>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                  Check again
                </Button>
              </Centered>
            ) : notOnGithub && setup ? (
              <PublishPanel projectId={projectId} setup={setup} onDone={load} />
            ) : (
              <Tabs
                value={tab}
                onValueChange={(v) => setTab(v as Tab)}
                className="flex min-h-0 flex-1 flex-col gap-0"
              >
                <div className="overflow-x-auto border-b px-3 py-2">
                  <TabsList className="flex-nowrap">
                    {tabs.map((t) => (
                      <TabsTrigger key={t.id} value={t.id} className="shrink-0 gap-1.5">
                        {t.label}
                        {t.count !== undefined && (
                          <span className="rounded-full bg-foreground/8 px-1.5 text-2xs tabular-nums text-muted-foreground">
                            {t.count}
                          </span>
                        )}
                      </TabsTrigger>
                    ))}
                  </TabsList>
                </div>

                <div className="rig-scroll min-h-0 flex-1 overflow-y-auto">
                  {tab === "review" ? (
                    <TabsContent value="review">
                      <ReviewTab onPick={() => onOpenChange(false)} onCount={setReviewCount} />
                    </TabsContent>
                  ) : tab === "issues" ? (
                    <TabsContent value="issues">
                      <IssuesTab
                        projectId={projectId}
                        repo={repoArg}
                        onPick={() => onOpenChange(false)}
                      />
                    </TabsContent>
                  ) : error ? (
                    <Centered>
                      <p className="max-w-sm text-center text-destructive">{error}</p>
                      <Button variant="outline" size="sm" onClick={() => void load()}>
                        Try again
                      </Button>
                    </Centered>
                  ) : !data || !lists ? (
                    <Centered>
                      <Spinner className="size-4" />
                    </Centered>
                  ) : (
                    <>
                      <TabsContent value="open">
                        <PrList
                          items={lists.open}
                          data={data}
                          projectId={projectId}
                          host={host}
                          forge={forge}
                          onDone={load}
                          empty={`No open ${host.noun}s.`}
                        />
                      </TabsContent>
                      <TabsContent value="stale">
                        <PrList
                          items={lists.stale}
                          data={data}
                          projectId={projectId}
                          host={host}
                          forge={forge}
                          onDone={load}
                          empty={`No ${host.noun}s left without an update for ${data.staleDays} days.`}
                        />
                      </TabsContent>
                      <TabsContent value="old">
                        <BranchList
                          items={lists.old}
                          data={data}
                          projectId={projectId}
                          host={host}
                          forge={forge}
                          onDone={load}
                          empty={`No branches left over from merged or ${host.closed.toLowerCase()} ${host.noun}s, or older than ${data.oldBranchDays} days without one.`}
                        />
                      </TabsContent>
                      {data.truncated && (
                        <p className="px-5 pb-4 text-2xs text-muted-foreground">
                          Only the first 500 branches and the 100 most recently updated open{" "}
                          {host.noun}s are listed.
                        </p>
                      )}
                    </>
                  )}
                </div>
              </Tabs>
            )}
          </DialogContent>
        </Dialog>
      </Previews.Provider>
    </PickedRepo.Provider>
  );
}

function Centered({ children }: { children: ReactNode }) {
  return (
    <div className="flex h-full min-h-48 flex-col items-center justify-center gap-3 px-6 py-10 text-sm text-muted-foreground">
      {children}
    </div>
  );
}

// ---------- Switching repos ----------

const PILL =
  "inline-flex h-6 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-border/70 bg-muted/40 px-2.5 text-2xs font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground";

/** The repo in the title, with a searchable list of the others the accounts can see. */
function RepoPicker({
  projectId,
  account,
  current,
  switched,
  onPick,
}: {
  projectId: string;
  /** Only this account's repos (picked in the window). */
  account?: string;
  current: GitHubSetup["repo"];
  switched: boolean;
  onPick: (repo: RepoRef | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const [repos, setRepos] = useState<GitHubRepoChoice[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A different account lists different repos.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset when the account changes
  useEffect(() => {
    setRepos(null);
    setError(null);
  }, [account]);
  useEffect(() => {
    if (!open || repos) return;
    request<GitHubRepoChoice[]>({ type: "github.repos", projectId, account })
      .then((list) =>
        setRepos(
          [...list].sort(
            (a, b) =>
              Number(b.project) - Number(a.project) ||
              Date.parse(b.pushedAt ?? "0") - Date.parse(a.pushedAt ?? "0"),
          ),
        ),
      )
      .catch((e) => setError(errText(e)));
  }, [open, repos, projectId, account]);

  const name = current ? `${current.owner}/${current.repo}` : "Pick a repository";
  const own = repos?.find((r) => r.project);
  const others = repos?.filter((r) => !r.project) ?? [];
  const pick = (r: GitHubRepoChoice) => {
    setOpen(false);
    onPick(r.project ? undefined : { owner: r.owner, repo: r.repo });
  };
  const item = (r: GitHubRepoChoice) => (
    <CommandItem
      key={`${r.owner}/${r.repo}`}
      value={`${r.owner}/${r.repo}`}
      onSelect={() => pick(r)}
      className="flex items-center gap-2 py-1.5"
    >
      <span className="min-w-0 flex-1 truncate">
        <span className="text-muted-foreground">{r.owner}/</span>
        {r.repo}
      </span>
      {r.private && <span className="text-2xs text-muted-foreground">private</span>}
      {current &&
        current.owner.toLowerCase() === r.owner.toLowerCase() &&
        current.repo.toLowerCase() === r.repo.toLowerCase() && <CheckIcon className="size-3.5" />}
    </CommandItem>
  );

  return (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="-ml-1 flex min-w-0 items-center gap-1 rounded-md px-1.5 py-0.5 transition-colors hover:bg-accent"
            aria-label="Switch repository"
          >
            <span className="truncate">{name}</span>
            <ChevronDownIcon className="size-3.5 shrink-0 opacity-60" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-80 p-0">
          <Command>
            <CommandInput placeholder="Search repositories" />
            <CommandList className="max-h-72">
              {error ? (
                <p className="px-3 py-4 text-xs text-destructive">{error}</p>
              ) : !repos ? (
                <div className="flex justify-center py-6">
                  <Spinner className="size-4" />
                </div>
              ) : (
                <>
                  <CommandEmpty>No repository matches.</CommandEmpty>
                  {own && <CommandGroup heading="This project">{item(own)}</CommandGroup>}
                  {others.length > 0 && (
                    <CommandGroup
                      heading={
                        account
                          ? `@${account}'s repositories, newest first`
                          : "Your repositories, newest first"
                      }
                    >
                      {others.map(item)}
                    </CommandGroup>
                  )}
                </>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {switched && (
        <button
          type="button"
          className={PILL}
          onClick={() => onPick(undefined)}
          title="Show this project's own repository again"
        >
          Back to this project's
        </button>
      )}
      {current && (
        <a
          href={current.url}
          target="_blank"
          rel="noreferrer"
          title={`Open ${current.owner}/${current.repo} on GitHub`}
          className={cn(PILL, "ml-auto")}
        >
          <ExternalLinkIcon className="size-3" />
          Open on GitHub
        </a>
      )}
    </span>
  );
}

// ---------- Accounts and publishing ----------

/** Which signed-in gh account this repo uses. Shows plain text with only one account. */
function AccountPicker({
  setup,
  readOnly,
  disabled,
  onPick,
}: {
  setup: GitHubSetup;
  readOnly: boolean;
  disabled: boolean;
  onPick: (login: string) => void;
}) {
  const label = setup.account ? `@${setup.account}` : "an account";
  const suffix = readOnly ? ", read only on this repo" : "";
  if (setup.accounts.length < 2 || !setup.repo)
    return <span>{setup.repo ? `Signed in as ${label}${suffix}` : "Not on GitHub yet"}</span>;
  return (
    <span className="flex items-center gap-1 whitespace-nowrap">
      Using
      <DropdownMenu>
        <DropdownMenuTrigger asChild disabled={disabled}>
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded px-1 font-medium text-foreground hover:bg-accent"
          >
            {label}
            <ChevronDownIcon className="size-3 opacity-60" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-max min-w-48 p-1">
          <DropdownMenuLabel className="whitespace-nowrap text-xs font-normal text-muted-foreground">
            GitHub accounts on this computer
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={setup.account ?? ""} onValueChange={onPick}>
            {setup.accounts.map((a) => (
              <DropdownMenuRadioItem
                key={a.login}
                value={a.login}
                disabled={!a.ok}
                className="gap-2 whitespace-nowrap py-1.5"
              >
                <img
                  src={`https://github.com/${encodeURIComponent(a.login)}.png?size=40`}
                  alt=""
                  className="size-4 shrink-0 rounded-full bg-muted"
                  onError={(e) => {
                    e.currentTarget.style.visibility = "hidden";
                  }}
                />
                <span className="flex-1">@{a.login}</span>
                {!a.ok && <span className="text-2xs text-destructive">Signed out</span>}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      {suffix && <span>{suffix.slice(2)}</span>}
    </span>
  );
}

/** The project has no GitHub remote: create a repo for it as one of the signed-in accounts. */
function PublishPanel({
  projectId,
  setup,
  onDone,
}: {
  projectId: string;
  setup: GitHubSetup;
  onDone: () => Promise<void>;
}) {
  const usable = setup.accounts.filter((a) => a.ok);
  const [account, setAccount] = useState(usable[0]?.login ?? "");
  const [name, setName] = useState(setup.suggestedName);
  const [priv, setPriv] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const publish = async () => {
    setBusy(true);
    setError(null);
    try {
      const s = await request<GitHubSetup>({
        type: "github.publish",
        projectId,
        account,
        name: name.trim(),
        private: priv,
      });
      toast.success(
        s.hasCommits
          ? `Published to github.com/${account}/${name.trim()}`
          : `Created github.com/${account}/${name.trim()}. Commit your files, then push.`,
      );
      await onDone();
    } catch (e) {
      setError(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-1 items-center justify-center px-6 py-8">
      <div className="w-full max-w-sm space-y-4 text-sm">
        <div className="space-y-1">
          <p className="font-medium">This project isn't on GitHub yet</p>
          <p className="text-[13px] text-muted-foreground">
            {setup.gitRepo
              ? "None of its git remotes point to GitHub. Create a repo for it to see pull requests and branches here."
              : "It isn't a git repository either. Publishing makes it one and creates the repo on GitHub."}
          </p>
        </div>
        <div className="space-y-1.5">
          <span className="text-xs text-muted-foreground">Account</span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" className="w-full justify-between font-normal">
                @{account}
                <ChevronDownIcon className="opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className="min-w-(--radix-dropdown-menu-trigger-width) p-1.5"
            >
              <DropdownMenuRadioGroup value={account} onValueChange={setAccount}>
                {usable.map((a) => (
                  <DropdownMenuRadioItem key={a.login} value={a.login} className="py-1.5">
                    @{a.login}
                    {a.active && <span className="text-2xs text-muted-foreground">gh default</span>}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <label className="block space-y-1.5">
          <span className="text-xs text-muted-foreground">Repository name</span>
          <Input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} />
        </label>
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span>
            Private
            <span className="block text-xs text-muted-foreground">
              {priv ? "Only you and people you invite can see it." : "Anyone can see it."}
            </span>
          </span>
          <Switch checked={priv} onCheckedChange={setPriv} />
        </label>
        {!setup.hasCommits && (
          <p className="text-xs text-muted-foreground">
            There are no commits yet, so nothing is uploaded. Commit your files, then push.
          </p>
        )}
        {error && <p className="text-xs text-destructive">{error}</p>}
        <Button
          className="w-full"
          disabled={busy || !account || !name.trim()}
          onClick={() => void publish()}
        >
          {busy && <Spinner />}
          Publish to GitHub
        </Button>
      </div>
    </div>
  );
}

// ---------- Pull requests ----------

type HostProps = { host: Host; forge: HostedForge };

function PrList({
  items,
  data,
  projectId,
  host,
  forge,
  onDone,
  empty,
}: {
  items: GitHubPrItem[];
  data: GitHubOverview;
  projectId: string;
  onDone: () => void;
  empty: string;
} & HostProps) {
  if (!items.length) return <Centered>{empty}</Centered>;
  return (
    <ul className="divide-y divide-border/60">
      {items.map((pr) => (
        <PrRow
          key={pr.number}
          pr={pr}
          data={data}
          projectId={projectId}
          host={host}
          forge={forge}
          onDone={onDone}
        />
      ))}
    </ul>
  );
}

type PrAction = "merge" | "close";

function PrRow({
  pr,
  data,
  projectId,
  host,
  forge,
  onDone,
}: {
  pr: GitHubPrItem;
  data: GitHubOverview;
  projectId: string;
  onDone: () => void;
} & HostProps) {
  const pickedRepo = useContext(PickedRepo);
  const preview = useContext(Previews).get(pr.number);
  const methods = pr.mergeMethods ?? data.mergeMethods;
  const [action, setAction] = useState<PrAction | null>(null);
  const [method, setMethod] = useState<GitHubMergeMethod>(methods[0] ?? "merge");
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [busy, setBusy] = useState(false);
  const canDelete = !pr.crossRepo && pr.head !== data.defaultBranch;
  const mergeBlocked = pr.draft
    ? "Draft"
    : pr.mergeable === "conflicting"
      ? "Has conflicts"
      : !methods.length
        ? "Merging is off for this repo"
        : null;

  const run = async () => {
    if (!action) return;
    setBusy(true);
    try {
      const res =
        action === "merge"
          ? await request<GitHubPrActionResult>({
              type: "github.mergePr",
              projectId,
              forge,
              repo: pickedRepo,
              number: pr.number,
              method,
              deleteBranch: canDelete && deleteBranch,
            })
          : await request<GitHubPrActionResult>({
              type: "github.closePr",
              projectId,
              forge,
              repo: pickedRepo,
              number: pr.number,
              deleteBranch: canDelete && deleteBranch,
            });
      toast.success(
        `${action === "merge" ? "Merged" : host.closed} ${host.sign}${pr.number}${res.branchDeleted ? ` and deleted ${pr.head}` : ""}`,
      );
      setAction(null);
      onDone();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <li className="px-5 py-3">
      <div className="flex items-start gap-3">
        <CircleDotIcon
          className={cn(
            "mt-0.5 size-4 shrink-0",
            pr.draft ? "text-muted-foreground" : "text-emerald-500",
          )}
        />
        <div className="min-w-0 flex-1">
          <a
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            className="line-clamp-2 text-[13px] font-medium leading-snug hover:underline"
          >
            {pr.title}
          </a>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-2xs text-muted-foreground">
            <span className="tabular-nums">
              {host.sign}
              {pr.number}
            </span>
            <span className="max-w-[14rem] truncate font-mono" title={`${pr.head} → ${pr.base}`}>
              {pr.head} → {pr.base}
            </span>
            <span>updated {ago(pr.updatedAt)}</span>
            {pr.author && pr.author !== data.viewer && <span>@{pr.author}</span>}
            {pr.draft && <Tag>Draft</Tag>}
            {pr.checks === "success" && <Tag tone="good">Checks pass</Tag>}
            {pr.checks === "failure" && <Tag tone="bad">Checks fail</Tag>}
            {pr.checks === "pending" && <Tag>Checks running</Tag>}
            {pr.review === "approved" && <Tag tone="good">Approved</Tag>}
            {pr.review === "changes_requested" && <Tag tone="bad">Changes requested</Tag>}
            {pr.review === "review_required" && <Tag>Review required</Tag>}
            {pr.mergeable === "conflicting" && <Tag tone="bad">Conflicts</Tag>}
          </div>
          {preview && <PreviewRow preview={preview} />}
        </div>
        {data.canWrite && !action && (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="outline"
              size="xs"
              disabled={!!mergeBlocked}
              title={mergeBlocked ?? undefined}
              onClick={() => setAction("merge")}
            >
              <GitMergeIcon /> Merge
            </Button>
            <Button variant="ghost" size="xs" onClick={() => setAction("close")}>
              <GitPullRequestClosedIcon /> {host.close}
            </Button>
          </div>
        )}
      </div>

      {action && (
        <div className="mt-3 ml-7 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted/40 px-3 py-2">
          {action === "merge" && methods.length > 1 && (
            <div className="flex rounded-md border bg-background p-0.5">
              {methods.map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setMethod(m)}
                  className={cn(
                    "rounded px-2 py-0.5 text-2xs transition-colors",
                    method === m
                      ? "bg-foreground/10 text-foreground"
                      : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {METHOD_LABEL[m]}
                </button>
              ))}
            </div>
          )}
          {action === "merge" && methods.length === 1 && (
            <span className="text-2xs text-muted-foreground">{METHOD_LABEL[method]}</span>
          )}
          {canDelete && (
            <label className="flex cursor-pointer items-center gap-1.5 text-2xs">
              <Checkbox
                checked={deleteBranch}
                onCheckedChange={(v) => setDeleteBranch(v === true)}
              />
              Delete branch{" "}
              <span className="max-w-[16rem] truncate font-mono text-muted-foreground">
                {pr.head}
              </span>
            </label>
          )}
          <span className="ml-auto flex items-center gap-1">
            <Button variant="ghost" size="xs" disabled={busy} onClick={() => setAction(null)}>
              Cancel
            </Button>
            <Button
              size="xs"
              variant={action === "close" ? "destructive" : "default"}
              disabled={busy}
              onClick={() => void run()}
            >
              {busy && <Spinner className="size-3" />}
              {action === "merge" ? "Merge" : host.close} {host.sign}
              {pr.number}
            </Button>
          </span>
        </div>
      )}
    </li>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** frontend?be=backend: the frontend preview talking to the linked backend PR's preview. */
function withBackend(fe: string, be: string): string {
  const [base, hash] = fe.split("#", 2);
  return `${base}${base?.includes("?") ? "&" : "?"}be=${be.replace(/\/$/, "")}${hash ? `#${hash}` : ""}`;
}

function PreviewRow({ preview }: { preview: PrPreviews }) {
  const fe = preview.links[0];
  const chips: {
    key: string;
    link: PrPreviewLink;
    tone?: "violet";
    title?: string;
    detail?: string;
  }[] = preview.links.map((l) => ({ key: l.url, link: l }));
  const others: PrPreviews["linked"] = [];
  for (const l of preview.linked) {
    const be = l.links[0];
    if (fe && be && l.backend) {
      chips.push({
        key: `be:${l.url}`,
        link: { url: withBackend(fe.url, be.url), label: `+ backend #${l.number}` },
        tone: "violet",
        detail: `?be=${hostOf(be.url)}`,
        title: `${fe.label} using ${l.repo}#${l.number}'s preview (${be.url}) as its backend`,
      });
      continue;
    }
    others.push(l);
  }
  if (!chips.length && !others.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1.5">
      {chips.map((c) => (
        <PreviewChip key={c.key} link={c.link} tone={c.tone} title={c.title} detail={c.detail} />
      ))}
      {others.map((l) => (
        <a
          key={l.url}
          href={l.url}
          target="_blank"
          rel="noreferrer"
          title={l.title}
          className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-2xs text-muted-foreground hover:bg-foreground/6 hover:text-foreground"
        >
          <LayersIcon className="size-3" />
          {l.repo.split("/")[1]}#{l.number}
          {!l.links.length && <span className="text-muted-foreground/70">· no preview</span>}
        </a>
      ))}
    </div>
  );
}

function PreviewChip({
  link,
  tone,
  title,
  detail,
}: {
  link: PrPreviewLink;
  tone?: "violet";
  title?: string;
  /** What to show after the label instead of the link's host. */
  detail?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Couldn't copy the link");
    }
  };
  return (
    <span
      className={cn(
        "inline-flex h-6 max-w-full items-center overflow-hidden rounded-md border text-2xs",
        tone === "violet"
          ? "border-violet-500/30 bg-violet-500/8 text-violet-700 dark:text-violet-300"
          : "border-sky-500/25 bg-sky-500/6 text-sky-700 dark:text-sky-300",
      )}
    >
      <a
        href={link.url}
        target="_blank"
        rel="noreferrer"
        title={title ?? (detail ? `${link.url}\n${detail}` : link.url)}
        className="flex min-w-0 items-center gap-1 px-1.5 hover:underline"
      >
        {tone === "violet" ? (
          <LayersIcon className="size-3 shrink-0" />
        ) : (
          <GlobeIcon className="size-3 shrink-0" />
        )}
        <span className="shrink-0 font-medium">{link.label}</span>
      </a>
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={`Copy ${link.label} link`}
        title="Copy link"
        className={cn(
          "flex h-full items-center border-l px-1.5 hover:bg-foreground/8",
          tone === "violet" ? "border-violet-500/30" : "border-sky-500/25",
        )}
      >
        {copied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
      </button>
    </span>
  );
}

function Tag({ children, tone }: { children: ReactNode; tone?: "good" | "bad" }) {
  return (
    <span
      className={cn(
        "rounded-full px-1.5 py-px text-2xs leading-4",
        tone === "good"
          ? "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
          : tone === "bad"
            ? "bg-destructive/12 text-destructive"
            : "bg-foreground/8 text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

// ---------- Branches ----------

function BranchList({
  items,
  data,
  projectId,
  host,
  forge,
  onDone,
  empty,
}: {
  items: GitHubBranchItem[];
  data: GitHubOverview;
  projectId: string;
  onDone: () => void;
  empty: string;
} & HostProps) {
  const pickedRepo = useContext(PickedRepo);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());

  // Drop picks that are no longer listed (deleted, or hidden by "Only mine").
  useEffect(() => {
    setPicked((prev) => {
      const names = new Set(items.map((b) => b.name));
      const next = new Set([...prev].filter((n) => names.has(n)));
      return next.size === prev.size ? prev : next;
    });
  }, [items]);

  if (!items.length) return <Centered>{empty}</Centered>;

  const remove = async (names: string[]) => {
    const ok = await confirmAction({
      title:
        names.length === 1
          ? `Delete ${names[0]} on ${host.name}?`
          : `Delete ${names.length} branches?`,
      description: `They're removed from origin. Local branches on this computer stay. ${host.restore}`,
      confirmLabel: names.length === 1 ? "Delete branch" : `Delete ${names.length} branches`,
      destructive: true,
    });
    if (!ok) return;
    setBusy(new Set(names));
    try {
      const res = await request<GitHubBranchDeleteResult>({
        type: "github.deleteBranches",
        projectId,
        forge,
        repo: pickedRepo,
        branches: names,
      });
      if (res.deleted.length)
        toast.success(
          res.deleted.length === 1
            ? `Deleted ${res.deleted[0]}`
            : `Deleted ${res.deleted.length} branches`,
        );
      for (const f of res.failed) toast.error(`${f.branch}: ${f.error}`);
      setPicked(new Set());
      onDone();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(new Set());
    }
  };

  const all = picked.size === items.length;
  return (
    <div>
      {data.canWrite && (
        <div className="sticky top-0 z-10 flex items-center gap-3 border-b bg-popover/95 px-5 py-2 backdrop-blur">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
            <Checkbox
              checked={all ? true : picked.size ? "indeterminate" : false}
              onCheckedChange={() => setPicked(all ? new Set() : new Set(items.map((b) => b.name)))}
            />
            {picked.size ? `${picked.size} selected` : "Select all"}
          </label>
          <Button
            className="ml-auto"
            variant="destructive"
            size="xs"
            disabled={!picked.size || busy.size > 0}
            onClick={() => void remove([...picked])}
          >
            <Trash2Icon />
            {picked.size > 1 ? `Delete ${picked.size} branches` : "Delete branch"}
          </Button>
        </div>
      )}
      <ul className="divide-y divide-border/60">
        {items.map((b) => (
          <li key={b.name} className="flex items-center gap-3 px-5 py-2.5">
            {data.canWrite ? (
              <Checkbox
                checked={picked.has(b.name)}
                aria-label={`Select ${b.name}`}
                onCheckedChange={(v) =>
                  setPicked((prev) => {
                    const next = new Set(prev);
                    if (v === true) next.add(b.name);
                    else next.delete(b.name);
                    return next;
                  })
                }
              />
            ) : (
              <GitBranchIcon className="size-4 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate font-mono text-[12.5px]" title={b.name}>
                {b.name}
              </div>
              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
                {b.pr ? (
                  <a
                    href={b.pr.url}
                    target="_blank"
                    rel="noreferrer"
                    className="min-w-0 max-w-full truncate hover:text-foreground hover:underline"
                  >
                    {host.sign}
                    {b.pr.number} {b.pr.state === "closed" ? host.closed.toLowerCase() : "merged"}{" "}
                    {ago(b.pr.at)}: {b.pr.title}
                  </a>
                ) : (
                  <span>last commit {ago(b.lastCommitAt)}</span>
                )}
                {(b.pr?.author ?? b.author) && (b.pr?.author ?? b.author) !== data.viewer && (
                  <span>@{b.pr?.author ?? b.author}</span>
                )}
              </div>
            </div>
            <a
              href={host.branchUrl(data.repo.url, b.name)}
              target="_blank"
              rel="noreferrer"
              aria-label={`Open ${b.name} on ${host.name}`}
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ExternalLinkIcon className="size-3.5" />
            </a>
            {data.canWrite && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={`Delete ${b.name}`}
                disabled={busy.size > 0}
                onClick={() => void remove([b.name])}
              >
                {busy.has(b.name) ? <Spinner className="size-3" /> : <Trash2Icon />}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---------- Review PRs ----------

/** Open pull requests that ask you (any signed-in account) for a review, on every repo. */
function ReviewTab({ onPick, onCount }: { onPick: () => void; onCount: (n: number) => void }) {
  const [result, setResult] = useState<ReviewRequestsResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<ReviewRequestsResult>({ type: "github.reviewRequests" })
      .then((res) => {
        if (cancelled) return;
        setResult(res);
        onCount(res.requests.length);
      })
      .catch((e) => !cancelled && setError(errText(e)));
    return () => {
      cancelled = true;
    };
  }, [onCount]);

  if (error)
    return (
      <Centered>
        <p className="text-destructive">{error}</p>
      </Centered>
    );
  if (!result)
    return (
      <Centered>
        <Spinner className="size-4" />
      </Centered>
    );
  const many = result.accounts.length > 1;
  return (
    <>
      {result.errors.length > 0 && (
        <p className="px-5 pt-3 text-2xs text-destructive">
          Couldn't check {result.errors.join("; ")}
        </p>
      )}
      {!result.requests.length ? (
        <Centered>No pull requests are waiting for your review.</Centered>
      ) : (
        <ul className="divide-y divide-border/60">
          {result.requests.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-5 py-2.5">
              <GitPullRequestIcon
                className={cn(
                  "size-4 shrink-0",
                  r.draft ? "text-muted-foreground" : "text-emerald-500",
                )}
              />
              <div className="min-w-0 flex-1">
                <a
                  href={r.url}
                  target="_blank"
                  rel="noreferrer"
                  className="line-clamp-2 text-[13px] leading-snug hover:underline"
                >
                  {r.title.trim() || "Untitled"}
                </a>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
                  <span className="font-mono">
                    {r.repo}#{r.number}
                  </span>
                  {r.author && <span>by {r.author}</span>}
                  {many && <span>asks {r.account}</span>}
                  {r.draft && <Tag>Draft</Tag>}
                  <span>{ago(new Date(r.updatedAt).toISOString())}</span>
                </div>
              </div>
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  onPick();
                  void aiReview(r, result);
                }}
              >
                <SparklesIcon /> AI review
              </Button>
              <a
                href={`${r.url}/files`}
                target="_blank"
                rel="noreferrer"
                aria-label="Review on GitHub"
                title="Review on GitHub"
                className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              >
                <ExternalLinkIcon className="size-3.5" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

// ---------- Issues ----------

function IssuesTab({
  projectId,
  repo,
  onPick,
}: {
  projectId: string;
  repo: RepoRef | undefined;
  onPick: () => void;
}) {
  const [issues, setIssues] = useState<IssuesListResult["issues"] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setIssues(null);
    setError(null);
    request<IssuesListResult>({ type: "github.issues", projectId, repo })
      .then((res) => !cancelled && setIssues(res.issues))
      .catch((e) => !cancelled && setError(errText(e)));
    return () => {
      cancelled = true;
    };
  }, [projectId, repo]);

  if (error)
    return (
      <Centered>
        <p className="text-destructive">{error}</p>
      </Centered>
    );
  if (!issues)
    return (
      <Centered>
        <Spinner className="size-4" />
      </Centered>
    );
  if (!issues.length) return <Centered>No open issues.</Centered>;
  return (
    <ul className="divide-y divide-border/60">
      {issues.map((issue) => (
        <li key={issue.id} className="flex items-center gap-3 px-5 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="line-clamp-2 text-[13px] leading-snug">
              {issue.title?.trim() || "Untitled"}
            </div>
            <div className="mt-0.5 font-mono text-2xs text-muted-foreground">{issue.key}</div>
          </div>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              prefillComposer(
                `Work on ${issue.key}: ${issue.title?.trim() || "Untitled"}${issue.url ? ` (${issue.url})` : ""}`,
              );
              onPick();
            }}
          >
            <CheckIcon /> Work on it
          </Button>
          {issue.url && (
            <a
              href={issue.url}
              target="_blank"
              rel="noreferrer"
              aria-label="Open on GitHub"
              className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            >
              <ExternalLinkIcon className="size-3.5" />
            </a>
          )}
        </li>
      ))}
    </ul>
  );
}

export function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="currentColor">
      <path d="M12 2C6.477 2 2 6.586 2 12.253c0 4.527 2.865 8.367 6.839 9.72.5.094.682-.222.682-.482 0-.237-.009-.866-.014-1.7-2.782.618-3.369-1.37-3.369-1.37-.455-1.18-1.11-1.494-1.11-1.494-.908-.636.069-.623.069-.623 1.004.072 1.532 1.055 1.532 1.055.892 1.566 2.341 1.114 2.91.852.091-.662.35-1.114.636-1.37-2.22-.259-4.555-1.14-4.555-5.077 0-1.122.39-2.04 1.03-2.759-.103-.26-.447-1.302.098-2.714 0 0 .84-.275 2.75 1.053A9.35 9.35 0 0 1 12 6.844c.85.004 1.705.117 2.504.344 1.909-1.328 2.747-1.053 2.747-1.053.546 1.412.202 2.454.1 2.714.64.72 1.028 1.637 1.028 2.759 0 3.948-2.34 4.815-4.566 5.068.359.317.679.943.679 1.901 0 1.372-.012 2.477-.012 2.814 0 .263.18.58.688.481A10.01 10.01 0 0 0 22 12.253C22 6.586 17.523 2 12 2z" />
    </svg>
  );
}
