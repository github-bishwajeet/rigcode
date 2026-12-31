import type {
  EventItem,
  EventsResult,
  NewsItem,
  NewsResult,
  PlatformIncident,
  PlatformStatus,
} from "@rigcode/contracts";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  LocateFixed,
  MapPin,
  MessageSquare,
  RefreshCw,
  SlidersHorizontal,
  TriangleAlert,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { desktop } from "@/lib/desktop";
import { cn } from "@/lib/utils";
import { request } from "../lib/connection";
import { set as setRig, useRig } from "../store";

// ---------- Shared feed, polled while Rig is open ----------

const POLL_MS = 10 * 60_000;
const SEEN_KEY = "rig.news.alerted";
const WATCH_KEY = "rig.news.platforms";
const TAB_KEY = "rig.news.tab";

let news: NewsResult | null = null;
let loading = false;
let failed: string | null = null;
/** Platform ids the user watches; null until they pick (the popular ones). */
let watched: string[] | null = (() => {
  try {
    const v = localStorage.getItem(WATCH_KEY);
    return v ? (JSON.parse(v) as string[]) : null;
  } catch {
    return null;
  }
})();
const subs = new Set<() => void>();
const emit = () => {
  for (const f of subs) f();
};

async function refresh(force = false) {
  if (loading && !force) return;
  loading = true;
  emit();
  try {
    news = await request<NewsResult>({
      type: "news.get",
      refresh: force,
      ...(watched ? { platforms: watched } : {}),
    });
    failed = null;
    alertNew(news);
  } catch (e) {
    failed = (e as Error).message;
  } finally {
    loading = false;
    emit();
  }
}

function setWatched(ids: string[]) {
  watched = ids;
  try {
    localStorage.setItem(WATCH_KEY, JSON.stringify(ids));
  } catch {}
  emit();
  void refresh();
}

let timer: ReturnType<typeof setInterval> | null = null;
function startPolling() {
  if (timer) return;
  void refresh();
  timer = setInterval(() => void refresh(), POLL_MS);
}

type Snap = {
  news: NewsResult | null;
  loading: boolean;
  failed: string | null;
  watched: string[] | null;
};
let snap: Snap = { news, loading, failed, watched };
function subscribe(f: () => void) {
  subs.add(f);
  return () => subs.delete(f);
}
function getSnapshot() {
  if (
    snap.news !== news ||
    snap.loading !== loading ||
    snap.failed !== failed ||
    snap.watched !== watched
  )
    snap = { news, loading, failed, watched };
  return snap;
}

function useNews() {
  const connected = useRig((s) => s.status === "connected");
  useEffect(() => {
    if (connected) startPolling();
  }, [connected]);
  return useSyncExternalStore(subscribe, getSnapshot);
}

const DAY = 24 * 3600_000;
const SERIOUS = new Set<PlatformIncident["impact"]>(["major", "critical"]);

/** A major outage that's still going and was updated in the last day. */
const alarming = (i: PlatformIncident) => SERIOUS.has(i.impact) && Date.now() - i.updatedAt < DAY;

/** Major outages on watched platforms that are still going and were updated in the last day. */
export function seriousIncidents(r: NewsResult | null) {
  const out: { platform: PlatformStatus; incident: PlatformIncident }[] = [];
  for (const p of r?.platforms ?? [])
    for (const i of p.active) if (alarming(i)) out.push({ platform: p, incident: i });
  return out;
}

/** A toast for each major outage Rig hasn't told the user about yet. */
function alertNew(r: NewsResult) {
  let seen: string[] = [];
  try {
    seen = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "[]") as string[];
  } catch {}
  const fresh = seriousIncidents(r).filter(({ incident }) => !seen.includes(incident.id));
  for (const { platform, incident } of fresh.slice(0, 3))
    toast.warning(`${platform.name}: ${incident.title}`, {
      description: `${cap(incident.status)} · ${incident.impact} outage`,
      duration: 15_000,
      action: { label: "View", onClick: () => setRig({ view: "news" }) },
    });
  if (!fresh.length) return;
  try {
    localStorage.setItem(
      SEEN_KEY,
      JSON.stringify([...seen, ...fresh.map((f) => f.incident.id)].slice(-200)),
    );
  } catch {}
}

/** Red dot by News in the sidebar while a watched platform has a major outage. */
export function NewsAlertDot({ className, withTip }: { className?: string; withTip?: boolean }) {
  const { news: r } = useNews();
  const serious = seriousIncidents(r);
  if (!serious.length) return null;
  const dot = <span className={cn("size-1.5 rounded-full bg-red-500", className)} />;
  if (!withTip) return dot;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{dot}</TooltipTrigger>
      <TooltipContent side="right">
        {[...new Set(serious.map((s) => s.platform.name))].join(", ")} having a major outage
      </TooltipContent>
    </Tooltip>
  );
}

// ---------- Page ----------

const cap = (s: string) => (s ? s[0]?.toUpperCase() + s.slice(1) : s);

function ago(t: number) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function domain(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

const IMPACT: Record<PlatformIncident["impact"], { dot: string; label: string; text: string }> = {
  none: { dot: "bg-emerald-500", label: "Notice", text: "text-muted-foreground" },
  maintenance: { dot: "bg-sky-500", label: "Maintenance", text: "text-sky-500" },
  minor: { dot: "bg-amber-400", label: "Minor", text: "text-amber-500" },
  major: { dot: "bg-orange-500", label: "Major", text: "text-orange-500" },
  critical: { dot: "bg-red-500", label: "Critical", text: "text-red-500" },
};
const RANK: Record<PlatformIncident["impact"], number> = {
  none: 0,
  maintenance: 1,
  minor: 2,
  major: 3,
  critical: 4,
};

const GROUPS: { id: PlatformStatus["group"]; label: string }[] = [
  { id: "ai", label: "AI" },
  { id: "dev", label: "Code and tools" },
  { id: "cloud", label: "Cloud and hosting" },
  { id: "data", label: "Databases" },
  { id: "comms", label: "Messaging" },
  { id: "work", label: "Work" },
  { id: "commerce", label: "Payments and shops" },
];

const PAGE = 20;

/** Tech headlines and the status of the platforms the user picked, each on its own tab. */
export function NewsPanel() {
  const { news: r, loading: busy, failed: error } = useNews();
  const [tab, setTab] = useState(() => {
    try {
      return localStorage.getItem(TAB_KEY) ?? "status";
    } catch {
      return "status";
    }
  });
  const [, tick] = useState(0);

  // Keep "x min ago" fresh.
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(t);
  }, []);

  const issues = (r?.platforms ?? []).filter((p) => p.active.length > 0).length;

  return (
    <div className="rig-scroll flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6 sm:py-10">
        <div className="flex items-center gap-3">
          <h1 className="text-lg font-semibold">News</h1>
          <span className="text-xs text-muted-foreground">{r ? `Updated ${ago(r.at)}` : null}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            className="ml-auto"
            aria-label="Refresh"
            disabled={busy}
            onClick={() => void refresh(true)}
          >
            <RefreshCw className={cn(busy && "animate-spin")} />
          </Button>
        </div>
        <p className="mt-1 mb-5 text-[13px] text-muted-foreground">
          Which platforms are having trouble right now, and fresh tech news. Rig checks every 10
          minutes and tells you when a platform you watch has a major outage.
        </p>

        {!r ? (
          error ? (
            <p className="text-[13px] text-destructive">{error}</p>
          ) : (
            <div className="flex justify-center py-10">
              <Spinner className="size-4" />
            </div>
          )
        ) : (
          <Tabs
            value={tab}
            onValueChange={(v) => {
              setTab(v);
              try {
                localStorage.setItem(TAB_KEY, v);
              } catch {}
            }}
          >
            <TabsList>
              <TabsTrigger value="status" className="gap-1.5">
                Platform status
                {issues > 0 && (
                  <span className="rounded-full bg-amber-500/15 px-1.5 text-2xs text-amber-600 tabular-nums dark:text-amber-400">
                    {issues}
                  </span>
                )}
              </TabsTrigger>
              <TabsTrigger value="news">Tech news</TabsTrigger>
              <TabsTrigger value="events">Events</TabsTrigger>
            </TabsList>
            <TabsContent value="status" className="mt-4">
              <StatusTab r={r} />
            </TabsContent>
            <TabsContent value="news" className="mt-4">
              <NewsTab r={r} />
            </TabsContent>
            <TabsContent value="events" className="mt-4">
              <EventsTab />
            </TabsContent>
          </Tabs>
        )}
      </div>
    </div>
  );
}

// ---------- Platform status ----------

function StatusTab({ r }: { r: NewsResult }) {
  const { watched: picked, loading: busy } = useSyncExternalStore(subscribe, getSnapshot);
  const ids = picked ?? r.defaults ?? r.platforms.map((p) => p.id);
  const shown = r.platforms.filter((p) => ids.includes(p.id));
  const sorted = [...shown].sort(
    (a, b) =>
      Number(b.active.length > 0) - Number(a.active.length > 0) ||
      RANK[b.impact] - RANK[a.impact] ||
      Number(b.recent.length > 0) - Number(a.recent.length > 0) ||
      a.name.localeCompare(b.name),
  );
  const troubled = sorted.filter((p) => p.active.length > 0 || p.impact !== "none");
  const resolved = shown.reduce((n, p) => n + p.recent.length, 0);

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-muted-foreground">
          Watching {ids.length} platform{ids.length === 1 ? "" : "s"}
        </span>
        {busy && <Spinner className="size-3.5" />}
        <PlatformPicker r={r} ids={ids} />
      </div>

      {shown.length === 0 ? (
        <p className="rounded-xl border bg-card/60 px-4 py-6 text-center text-[13px] text-muted-foreground">
          Pick the platforms you rely on to see their status here.
        </p>
      ) : (
        <>
          <div
            className={cn(
              "mb-3 flex items-center gap-2 rounded-xl border px-4 py-2.5 text-[13px]",
              troubled.length
                ? "border-amber-500/30 bg-amber-500/5"
                : "border-emerald-500/25 bg-emerald-500/5",
            )}
          >
            <span
              className={cn(
                "size-2 rounded-full",
                troubled.length ? "bg-amber-500" : "bg-emerald-500",
              )}
            />
            {troubled.length
              ? `${troubled.length} of ${shown.length} platforms have trouble right now. Open a card to see what's going on.`
              : "Everything you watch is up."}
            {resolved > 0 && (
              <span className="ml-auto text-xs text-muted-foreground">
                {resolved} resolved in the last two days
              </span>
            )}
          </div>

          <div className="grid grid-flow-row-dense gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {sorted.map((p) => (
              <PlatformCard key={p.id} p={p} />
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** Pick any number of platforms from the catalog, grouped, with search. */
function PlatformPicker({ r, ids }: { r: NewsResult; ids: string[] }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Set<string>>(new Set(ids));
  const catalog = r.catalog ?? [];
  useEffect(() => {
    if (open) setDraft(new Set(ids));
  }, [open, ids]);
  const toggle = (id: string) =>
    setDraft((d) => {
      const next = new Set(d);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const apply = () => {
    setOpen(false);
    const next = catalog.filter((c) => draft.has(c.id)).map((c) => c.id);
    if (next.join() !== ids.join()) setWatched(next);
  };
  return (
    <Popover open={open} onOpenChange={(o) => (o ? setOpen(true) : apply())}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="ml-auto">
          <SlidersHorizontal /> Choose platforms
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 p-0">
        <Command>
          <CommandInput placeholder={`Search ${catalog.length} platforms`} />
          <div className="flex items-center gap-2 border-b px-3 py-1.5 text-2xs text-muted-foreground">
            <span>{draft.size} picked</span>
            <button
              type="button"
              className="ml-auto hover:text-foreground"
              onClick={() => setDraft(new Set(r.defaults ?? []))}
            >
              Popular
            </button>
            <button
              type="button"
              className="hover:text-foreground"
              onClick={() => setDraft(new Set(catalog.map((c) => c.id)))}
            >
              All
            </button>
            <button
              type="button"
              className="hover:text-foreground"
              onClick={() => setDraft(new Set())}
            >
              None
            </button>
          </div>
          <CommandList className="max-h-80">
            <CommandEmpty>No platform matches.</CommandEmpty>
            {GROUPS.map((g) => {
              const items = catalog.filter((c) => c.group === g.id);
              if (!items.length) return null;
              return (
                <CommandGroup key={g.id} heading={g.label}>
                  {items.map((c) => (
                    <CommandItem
                      key={c.id}
                      value={`${c.name} ${g.label}`}
                      onSelect={() => toggle(c.id)}
                      className="gap-2"
                    >
                      <span
                        className={cn(
                          "flex size-4 items-center justify-center rounded border",
                          draft.has(c.id) && "border-primary bg-primary text-primary-foreground",
                        )}
                      >
                        {draft.has(c.id) && <Check className="size-3" />}
                      </span>
                      {c.name}
                    </CommandItem>
                  ))}
                </CommandGroup>
              );
            })}
          </CommandList>
          <div className="border-t p-2">
            <Button size="sm" className="w-full" onClick={apply}>
              Show {draft.size} platform{draft.size === 1 ? "" : "s"}
            </Button>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

const TINT: Record<PlatformIncident["impact"], string> = {
  none: "",
  maintenance: "border-sky-500/30 bg-sky-500/[0.04]",
  minor: "border-amber-500/35 bg-amber-500/[0.05]",
  major: "border-orange-500/40 bg-orange-500/[0.06]",
  critical: "border-red-500/40 bg-red-500/[0.06]",
};

function plural(n: number, one: string) {
  return `${n} ${one}${n === 1 ? "" : "s"}`;
}

/**
 * One platform. With ongoing or recently resolved incidents it opens like an accordion, taking
 * the whole row, to show them; otherwise it links to the status page.
 */
function PlatformCard({ p }: { p: PlatformStatus }) {
  const trouble = !p.error && (p.active.length > 0 || p.impact !== "none");
  const worst = p.active.reduce<PlatformIncident["impact"]>(
    (w, i) => (RANK[i.impact] > RANK[w] ? i.impact : w),
    p.impact,
  );
  const look = IMPACT[worst];
  const has = p.active.length + p.recent.length > 0;
  const [open, setOpen] = useState(() => p.active.some(alarming));
  const summary = p.error
    ? "Couldn't check its status page"
    : p.active.length
      ? `${plural(p.active.length, "ongoing incident")}`
      : p.summary;

  const head = (
    <>
      <span
        className={cn(
          "size-2.5 shrink-0 rounded-full",
          p.error ? "bg-muted-foreground/40" : trouble ? look.dot : "bg-emerald-500",
          trouble && RANK[worst] >= RANK.major && "animate-pulse",
        )}
      />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-medium">{p.name}</span>
          {trouble && (
            <span className={cn("shrink-0 text-2xs font-semibold", look.text)}>{look.label}</span>
          )}
        </span>
        <span className="block truncate text-2xs text-muted-foreground">
          {summary}
          {!p.active.length && p.recent.length > 0 && ` · ${p.recent.length} resolved recently`}
        </span>
      </span>
    </>
  );

  if (!has)
    return (
      <a
        href={p.url}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-2.5 rounded-lg border bg-card/60 px-3 py-2 transition-colors hover:bg-muted/60"
      >
        {head}
      </a>
    );

  return (
    <div
      className={cn(
        "rounded-lg border bg-card/60 transition-colors",
        trouble && TINT[worst],
        open && "col-span-full",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-muted/40"
      >
        {head}
        <ChevronDown
          className={cn(
            "size-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>
      {open && (
        <div className="border-t px-3 pt-2 pb-3">
          {p.active.length > 0 && (
            <ul className="space-y-2">
              {p.active.map((i) => (
                <IncidentItem key={i.id} incident={i} />
              ))}
            </ul>
          )}
          {p.recent.length > 0 && (
            <>
              <p className="mt-3 mb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                Resolved in the last two days
              </p>
              <ul className="space-y-1">
                {p.recent.map((i) => (
                  <li key={i.id} className="flex items-baseline gap-2 text-xs">
                    <Check className="size-3 shrink-0 translate-y-0.5 text-emerald-500" />
                    <a
                      href={i.url}
                      target="_blank"
                      rel="noreferrer"
                      className="min-w-0 truncate text-muted-foreground hover:text-foreground hover:underline"
                    >
                      {i.title}
                    </a>
                    <span className="ml-auto shrink-0 text-2xs text-muted-foreground">
                      {ago(i.resolvedAt ?? i.updatedAt)}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <a
            href={p.url}
            target="_blank"
            rel="noreferrer"
            className="mt-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
          >
            Open the {p.name} status page <ExternalLink className="size-3" />
          </a>
        </div>
      )}
    </div>
  );
}

const STAGE: Record<string, string> = {
  investigating: "bg-red-500/12 text-red-600 dark:text-red-400",
  identified: "bg-orange-500/12 text-orange-600 dark:text-orange-400",
  monitoring: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  scheduled: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  in_progress: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
};

function IncidentItem({ incident: i }: { incident: PlatformIncident }) {
  const look = IMPACT[i.impact];
  const stage = i.status.toLowerCase().replace(/\s+/g, "_");
  return (
    <li
      className={cn(
        "rounded-md bg-background/70 px-3 py-2",
        alarming(i) && "ring-1 ring-red-500/30",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {alarming(i) ? (
          <TriangleAlert className="size-3.5 shrink-0 text-red-500" />
        ) : (
          <span className={cn("size-2 shrink-0 rounded-full", look.dot)} />
        )}
        <a
          href={i.url}
          target="_blank"
          rel="noreferrer"
          className="min-w-0 flex-1 text-[13px] leading-snug font-medium hover:underline"
        >
          {i.title}
        </a>
        <span
          className={cn(
            "rounded-full px-1.5 py-px text-2xs font-medium",
            STAGE[stage] ?? "bg-foreground/8 text-muted-foreground",
          )}
        >
          {cap(i.status.replace(/_/g, " "))}
        </span>
      </div>
      {i.update && (
        <p className="mt-1 line-clamp-3 pl-4 text-xs text-muted-foreground">{i.update}</p>
      )}
      <p className="mt-1 pl-4 text-2xs text-muted-foreground">
        Started {ago(i.startedAt)} · updated {ago(i.updatedAt)}
      </p>
    </li>
  );
}

// ---------- Tech news ----------

/** Each feed's mark, so the source reads at a glance. */
const SOURCE_LOOK: Record<string, { mark: string; color: string }> = {
  hn: { mark: "Y", color: "#ff6600" },
  lobsters: { mark: "L", color: "#ac130d" },
  verge: { mark: "V", color: "#5200ff" },
  ars: { mark: "A", color: "#ff4e00" },
  techcrunch: { mark: "TC", color: "#0a9e01" },
};

/** Topics guessed from a headline, first match wins, so a list can be skimmed by subject. */
const TOPICS: { label: string; re: RegExp; cls: string }[] = [
  {
    label: "AI",
    re: /\b(AI|A\.I\.|LLMs?|GPT[\w.-]*|ChatGPT|OpenAI|Anthropic|Claude|Gemini|Copilot|Llama|Mistral|DeepSeek|agents?|machine learning|neural|chatbot|diffusion|transformer)\b/i,
    cls: "bg-violet-500/12 text-violet-600 dark:text-violet-300",
  },
  {
    label: "Security",
    re: /\b(security|vulnerab\w*|exploit\w*|CVE-[\d-]+|hack\w*|breach\w*|malware|ransomware|phishing|zero-day|backdoor|leak\w*|privacy|encrypt\w*|surveillance)\b/i,
    cls: "bg-red-500/12 text-red-600 dark:text-red-400",
  },
  {
    label: "Outage",
    re: /\b(outage|down for|went down|downtime|incident|disruption)\b/i,
    cls: "bg-orange-500/12 text-orange-600 dark:text-orange-400",
  },
  {
    label: "Funding",
    re: /\b(raises?|raised|funding|Series [A-F]|valuation|IPO|acquir\w*|acquisition|layoffs?|startup)\b/i,
    cls: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  },
  {
    label: "Code",
    re: /\b(Rust|Golang|Python|JavaScript|TypeScript|Zig|C\+\+|compiler|Linux|kernel|database|Postgres\w*|SQLite|Git|GitHub|open[- ]source|programming|developers?|API|framework|WebAssembly|Wasm)\b/i,
    cls: "bg-sky-500/12 text-sky-600 dark:text-sky-400",
  },
  {
    label: "Hardware",
    re: /\b(chips?|CPU|GPU|Nvidia|AMD|Intel|TSMC|Apple Silicon|iPhone|Pixel|laptop|battery|semiconductor\w*|robot\w*)\b/i,
    cls: "bg-amber-500/14 text-amber-700 dark:text-amber-400",
  },
  {
    label: "Policy",
    re: /\b(FTC|EU|antitrust|lawsuit|sues?|court|regulat\w*|Congress|Senate|government|legislation)\b/i,
    cls: "bg-slate-500/14 text-slate-600 dark:text-slate-300",
  },
  {
    label: "Space",
    re: /\b(SpaceX|NASA|rocket|satellite|orbit\w*|Starship|Mars|lunar)\b/i,
    cls: "bg-indigo-500/12 text-indigo-600 dark:text-indigo-300",
  },
];

function topicOf(title: string) {
  return TOPICS.find((t) => t.re.test(title)) ?? null;
}

const hot = (i: NewsItem) => (i.points ?? 0) >= 300 || (i.comments ?? 0) >= 200;

function dayOf(t: number) {
  const d = new Date(t);
  const today = new Date();
  const y = new Date(Date.now() - DAY);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

function NewsTab({ r }: { r: NewsResult }) {
  const [source, setSource] = useState("all");
  const [topic, setTopic] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const bySource = useMemo(
    () => r.items.filter((i) => source === "all" || i.source === source),
    [r, source],
  );
  const items = useMemo(
    () => bySource.filter((i) => !topic || topicOf(i.title)?.label === topic),
    [bySource, topic],
  );
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const i of bySource) {
      const t = topicOf(i.title)?.label;
      if (t) m.set(t, (m.get(t) ?? 0) + 1);
    }
    return m;
  }, [bySource]);
  // The most talked-about of the last day, on top of the first page.
  const top = useMemo(
    () =>
      topic || page > 0
        ? []
        : [...items]
            .filter((i) => Date.now() - i.at < DAY && i.points != null)
            .sort((a, b) => (b.points ?? 0) - (a.points ?? 0))
            .slice(0, 3),
    [items, topic, page],
  );
  const rest = useMemo(() => items.filter((i) => !top.includes(i)), [items, top]);
  const pages = Math.max(1, Math.ceil(rest.length / PAGE));
  const at = Math.min(page, pages - 1);
  const names = new Map(r.sources.map((s) => [s.id, s.name]));
  const shown = rest.slice(at * PAGE, at * PAGE + PAGE);
  const days: { day: string; list: NewsItem[] }[] = [];
  for (const i of shown) {
    const d = dayOf(i.at);
    const last = days[days.length - 1];
    if (last?.day === d) last.list.push(i);
    else days.push({ day: d, list: [i] });
  }

  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        {[{ id: "all", name: "All", ok: true }, ...r.sources].map((s) => {
          const look = SOURCE_LOOK[s.id];
          return (
            <button
              key={s.id}
              type="button"
              onClick={() => {
                setSource(s.id);
                setPage(0);
              }}
              title={s.ok ? undefined : "Couldn't load this one"}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs transition-colors",
                source === s.id
                  ? "border-foreground/20 bg-foreground/8 text-foreground"
                  : "border-transparent text-muted-foreground hover:text-foreground",
                !s.ok && "line-through opacity-60",
              )}
            >
              {look && <span className="size-2 rounded-full" style={{ background: look.color }} />}
              {s.name}
            </button>
          );
        })}
      </div>
      {counts.size > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-2xs text-muted-foreground">Topics</span>
          {TOPICS.filter((t) => counts.has(t.label)).map((t) => (
            <button
              key={t.label}
              type="button"
              onClick={() => {
                setTopic((x) => (x === t.label ? null : t.label));
                setPage(0);
              }}
              className={cn(
                "rounded-md px-2 py-0.5 text-2xs font-medium transition-opacity",
                t.cls,
                topic && topic !== t.label && "opacity-40 hover:opacity-80",
                topic === t.label && "ring-1 ring-current",
              )}
            >
              {t.label} <span className="tabular-nums opacity-70">{counts.get(t.label)}</span>
            </button>
          ))}
          {topic && (
            <button
              type="button"
              onClick={() => setTopic(null)}
              className="text-2xs text-muted-foreground hover:text-foreground hover:underline"
            >
              Clear
            </button>
          )}
        </div>
      )}
      {items.length === 0 ? (
        <p className="py-6 text-[13px] text-muted-foreground">Nothing here.</p>
      ) : (
        <>
          {top.length > 0 && (
            <section className="mb-5">
              <h3 className="mb-2 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                Most discussed today
              </h3>
              <div className="grid gap-2 sm:grid-cols-3">
                {top.map((i, n) => (
                  <TopCard
                    key={i.id}
                    item={i}
                    rank={n + 1}
                    source={names.get(i.source) ?? i.source}
                  />
                ))}
              </div>
            </section>
          )}
          {days.map((d) => (
            <section key={d.day} className="mb-4">
              <h3 className="mb-1.5 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                {d.day}
              </h3>
              <ul className="divide-y overflow-hidden rounded-xl border bg-card/60">
                {d.list.map((i) => (
                  <NewsRow key={i.id} item={i} source={names.get(i.source) ?? i.source} />
                ))}
              </ul>
            </section>
          ))}
          {pages > 1 && (
            <div className="mt-3 flex items-center justify-center gap-3 text-xs text-muted-foreground">
              <Button variant="ghost" size="sm" disabled={at === 0} onClick={() => setPage(at - 1)}>
                <ChevronLeft /> Newer
              </Button>
              <span className="tabular-nums">
                Page {at + 1} of {pages}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={at >= pages - 1}
                onClick={() => setPage(at + 1)}
              >
                Older <ChevronRight />
              </Button>
            </div>
          )}
        </>
      )}
    </>
  );
}

function SourceMark({ id, size = 28 }: { id: string; size?: number }) {
  const look = SOURCE_LOOK[id] ?? { mark: id.slice(0, 1).toUpperCase(), color: "#6b7280" };
  return (
    <span
      style={{ width: size, height: size, background: look.color }}
      className="flex shrink-0 items-center justify-center rounded-md text-[11px] font-bold text-white"
    >
      {look.mark}
    </span>
  );
}

/** The headline's picture; the source's mark on its colour when there's none (or it won't load). */
function Picture({ item, className }: { item: NewsItem; className?: string }) {
  const [broken, setBroken] = useState(false);
  const look = SOURCE_LOOK[item.source] ?? {
    mark: item.source.slice(0, 1).toUpperCase(),
    color: "#6b7280",
  };
  if (!item.image || broken)
    return (
      <span
        aria-hidden
        style={{ background: `linear-gradient(135deg, ${look.color}, ${look.color}99)` }}
        className={cn(
          "flex shrink-0 items-center justify-center overflow-hidden text-sm font-bold text-white/90",
          className,
        )}
      >
        {look.mark}
      </span>
    );
  return (
    <img
      src={item.image}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
      className={cn("shrink-0 bg-muted object-cover", className)}
    />
  );
}

function Meta({ item, source, inLink }: { item: NewsItem; source: string; inLink?: boolean }) {
  const site = domain(item.url);
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-2xs text-muted-foreground">
      <span className="font-medium text-foreground/70">{source}</span>
      {/* Aggregators link out; the site feeds are their own site. */}
      {item.discussion && site && <span className="truncate">{site}</span>}
      {item.points != null && (
        <span className={cn("tabular-nums", hot(item) && "font-semibold text-orange-500")}>
          ▲ {item.points}
        </span>
      )}
      {item.discussion && inLink && (
        <span className="inline-flex items-center gap-1 tabular-nums">
          <MessageSquare className="size-3" />
          {item.comments ?? 0}
        </span>
      )}
      {item.discussion && !inLink && (
        <a
          href={item.discussion}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 tabular-nums hover:text-foreground hover:underline"
        >
          <MessageSquare className="size-3" />
          {item.comments ?? 0}
        </a>
      )}
      <span>{ago(item.at)}</span>
    </div>
  );
}

function TopCard({ item, rank, source }: { item: NewsItem; rank: number; source: string }) {
  const t = topicOf(item.title);
  return (
    <a
      href={item.url}
      target="_blank"
      rel="noreferrer"
      className="group flex flex-col overflow-hidden rounded-xl border bg-card/60 transition-colors hover:border-foreground/20 hover:bg-muted/40"
    >
      <Picture item={item} className="aspect-[16/9] w-full border-b" />
      <div className="flex flex-1 flex-col p-3">
        <div className="mb-2 flex items-center gap-2">
          <span className="text-lg leading-none font-bold text-muted-foreground/50 tabular-nums">
            {rank}
          </span>
          <SourceMark id={item.source} size={20} />
          {t && (
            <span className={cn("rounded-md px-1.5 py-px text-2xs font-medium", t.cls)}>
              {t.label}
            </span>
          )}
          {hot(item) && <span className="ml-auto text-2xs font-semibold text-orange-500">Hot</span>}
        </div>
        <span className="line-clamp-3 text-[13px] leading-snug font-semibold group-hover:underline">
          {item.title}
        </span>
        <div className="mt-auto">
          <Meta item={item} source={source} inLink />
        </div>
      </div>
    </a>
  );
}

function NewsRow({ item, source }: { item: NewsItem; source: string }) {
  const t = topicOf(item.title);
  return (
    <li className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/30">
      <a href={item.url} target="_blank" rel="noreferrer" tabIndex={-1} aria-label={item.title}>
        <Picture
          item={item}
          className="h-[68px] w-[104px] rounded-lg border sm:h-[76px] sm:w-[120px]"
        />
      </a>
      <div className="min-w-0 flex-1">
        <div className="flex items-start gap-2">
          <a
            href={item.url}
            target="_blank"
            rel="noreferrer"
            className="min-w-0 flex-1 text-[14px] leading-snug font-medium hover:underline"
          >
            {item.title}
          </a>
          {t && (
            <span
              className={cn("mt-0.5 shrink-0 rounded-md px-1.5 py-px text-2xs font-medium", t.cls)}
            >
              {t.label}
            </span>
          )}
        </div>
        <Meta item={item} source={source} />
      </div>
    </li>
  );
}

// ---------- Events ----------

const EVENTS_CATEGORY_KEY = "rig.events.category";
const EVENTS_DEVICE_KEY = "rig.events.device";

const readKey = (key: string) => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const writeKey = (key: string, value: string | null) => {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
};

/** The device's location, rounded to about a kilometre (that's all a list of events needs). */
let deviceSpot: { at: number; lat: number; lon: number } | null = null;
function deviceLocation(): Promise<{ lat: number; lon: number }> {
  if (deviceSpot && Date.now() - deviceSpot.at < 30 * 60_000) return Promise.resolve(deviceSpot);
  const round = (n: number) => Math.round(n * 100) / 100;
  // The desktop app asks the system: Electron's own geolocation needs a Google key and never answers.
  if (desktop?.location) {
    return desktop.location().then((r) => {
      if ("error" in r)
        throw new Error(
          r.error === "denied"
            ? "Location access is off for Rig. Turn it on in your system's privacy settings, or use your internet address."
            : r.error === "off"
              ? "Location Services is off. Turn it on in your system's privacy settings, or use your internet address."
              : "Couldn't get your location.",
        );
      deviceSpot = { at: Date.now(), lat: round(r.lat), lon: round(r.lon) };
      return deviceSpot;
    });
  }
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("This device can't share its location with Rig."));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (p) => {
        deviceSpot = {
          at: Date.now(),
          lat: round(p.coords.latitude),
          lon: round(p.coords.longitude),
        };
        resolve(deviceSpot);
      },
      (e) =>
        reject(
          new Error(
            e.code === e.PERMISSION_DENIED
              ? "Location access is off for Rig. Turn it on in your system's privacy settings, or use your internet address."
              : "Couldn't get your location.",
          ),
        ),
      { maximumAge: 30 * 60_000, timeout: 15_000 },
    );
  });
}

function eventDay(t: number) {
  const d = new Date(t);
  const today = new Date();
  const tomorrow = new Date(Date.now() + DAY);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === tomorrow.toDateString()) return "Tomorrow";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

function EventsTab() {
  const [category, setCategory] = useState(() => readKey(EVENTS_CATEGORY_KEY) ?? "tech");
  const [useDevice, setUseDevice] = useState(() => readKey(EVENTS_DEVICE_KEY) === "1");
  const [result, setResult] = useState<EventsResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let live = true;
    setBusy(true);
    setError(null);
    void (async () => {
      let near: { lat: number; lon: number } | null = null;
      if (useDevice)
        try {
          near = await deviceLocation();
        } catch (e) {
          if (live) setError(`${(e as Error).message} Showing events near your internet address.`);
        }
      try {
        const r = await request<EventsResult>({
          type: "events.get",
          category,
          near,
          refresh: nonce > 0,
        });
        if (live) setResult(r);
      } catch (e) {
        if (live) setError((e as Error).message);
      } finally {
        if (live) setBusy(false);
      }
    })();
    return () => {
      live = false;
    };
  }, [category, useDevice, nonce]);

  const pick = (id: string) => {
    setCategory(id);
    writeKey(EVENTS_CATEGORY_KEY, id);
  };
  const switchDevice = (on: boolean) => {
    setUseDevice(on);
    writeKey(EVENTS_DEVICE_KEY, on ? "1" : null);
  };

  const categories = result?.categories ?? [{ id: "tech", name: "Tech" }];
  const place = result?.place;
  const where = place?.city ?? (place ? "you" : null);
  const days: { day: string; list: EventItem[] }[] = [];
  for (const e of result?.events ?? []) {
    const d = eventDay(e.start);
    const last = days[days.length - 1];
    if (last?.day === d) last.list.push(e);
    else days.push({ day: d, list: [e] });
  }
  const name = categories.find((c) => c.id === category)?.name ?? "";

  return (
    <>
      <div className="mb-2 flex flex-wrap items-center gap-1.5">
        {[...categories, { id: "all", name: "All" }].map((c) => (
          <button
            key={c.id}
            type="button"
            onClick={() => pick(c.id)}
            className={cn(
              "rounded-full border px-2.5 py-0.5 text-xs transition-colors",
              category === c.id
                ? "border-foreground/20 bg-foreground/8 text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {c.name}
          </button>
        ))}
      </div>
      <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
        <MapPin className="size-3.5" />
        {where ? (
          <span>
            Near <span className="font-medium text-foreground/80">{where}</span>
            {place?.from === "ip" ? ", from your internet address" : ", from your location"}
          </span>
        ) : (
          <span>Finding where you are…</span>
        )}
        <button
          type="button"
          onClick={() => switchDevice(!useDevice)}
          className="inline-flex items-center gap-1 text-foreground/80 hover:text-foreground hover:underline"
        >
          {useDevice ? (
            "Use internet address instead"
          ) : (
            <>
              <LocateFixed className="size-3.5" /> Use my precise location
            </>
          )}
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="ml-auto"
          aria-label="Refresh events"
          disabled={busy}
          onClick={() => setNonce((n) => n + 1)}
        >
          <RefreshCw className={cn(busy && "animate-spin")} />
        </Button>
      </div>
      {error && <p className="mb-3 text-[13px] text-amber-600 dark:text-amber-400">{error}</p>}
      {result?.error && <p className="mb-3 text-[13px] text-destructive">{result.error}</p>}
      {!result ? (
        <div className="flex justify-center py-10">
          <Spinner className="size-4" />
        </div>
      ) : result.events.length === 0 && !result.error ? (
        <p className="py-6 text-[13px] text-muted-foreground">
          No upcoming {category === "all" ? "" : `${name} `}events near {where ?? "you"} on Luma.
          {category !== "all" && (
            <>
              {" "}
              <button
                type="button"
                className="underline hover:text-foreground"
                onClick={() => pick("all")}
              >
                See all events
              </button>
            </>
          )}
        </p>
      ) : (
        <div className={cn(busy && "opacity-60 transition-opacity")}>
          {days.map((d) => (
            <section key={d.day} className="mb-5">
              <h3 className="mb-2 text-2xs font-semibold tracking-wide text-muted-foreground uppercase">
                {d.day}
              </h3>
              <div className="grid gap-3 sm:grid-cols-2">
                {d.list.map((e) => (
                  <EventCard key={e.id} e={e} />
                ))}
              </div>
            </section>
          ))}
          <p className="pt-1 text-2xs text-muted-foreground">
            Events from{" "}
            <a href="https://lu.ma/discover" target="_blank" rel="noreferrer" className="underline">
              Luma
            </a>
            .
          </p>
        </div>
      )}
    </>
  );
}

function EventCard({ e }: { e: EventItem }) {
  const [broken, setBroken] = useState(false);
  const start = new Date(e.start);
  const time = start.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const month = start.toLocaleDateString(undefined, { month: "short" });
  const away =
    e.distanceKm == null || e.online
      ? null
      : e.distanceKm < 1
        ? "under 1 km"
        : `${e.distanceKm < 10 ? e.distanceKm.toFixed(1) : Math.round(e.distanceKm)} km`;
  return (
    <a
      href={e.url}
      target="_blank"
      rel="noreferrer"
      className="group flex flex-col overflow-hidden rounded-xl border bg-card/60 transition-colors hover:border-foreground/20 hover:bg-muted/40"
    >
      <div className="relative aspect-[2/1] w-full overflow-hidden border-b bg-muted">
        {e.image && !broken ? (
          <img
            src={e.image}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
            className="size-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
          />
        ) : (
          <div className="size-full bg-gradient-to-br from-violet-500/40 via-sky-500/30 to-emerald-500/30" />
        )}
        <div className="absolute top-2 left-2 flex flex-col items-center rounded-lg bg-background/90 px-2 py-1 leading-none shadow-sm backdrop-blur">
          <span className="text-[10px] font-semibold text-red-500 uppercase">{month}</span>
          <span className="text-base font-bold tabular-nums">{start.getDate()}</span>
        </div>
        {(e.free || e.soldOut) && (
          <span
            className={cn(
              "absolute top-2 right-2 rounded-full px-2 py-0.5 text-2xs font-semibold shadow-sm",
              e.soldOut ? "bg-red-500 text-white" : "bg-emerald-500 text-white",
            )}
          >
            {e.soldOut ? "Sold out" : "Free"}
          </span>
        )}
      </div>
      <div className="flex flex-1 flex-col p-3">
        <span className="line-clamp-2 text-[13px] leading-snug font-semibold group-hover:underline">
          {e.name}
        </span>
        <span className="mt-1 text-2xs text-muted-foreground">
          {start.toLocaleDateString(undefined, { weekday: "short" })}, {time}
          {e.host && <> · {e.host}</>}
        </span>
        <div className="mt-auto flex flex-wrap items-center gap-x-2 gap-y-0.5 pt-1.5 text-2xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            <MapPin className="size-3 shrink-0" />
            <span className="truncate">
              {e.online ? "Online" : e.venue || e.city || "Location on Luma"}
            </span>
          </span>
          {away && <span className="tabular-nums">{away}</span>}
          {e.going != null && e.going > 0 && (
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Users className="size-3" />
              {e.going} going
            </span>
          )}
        </div>
      </div>
    </a>
  );
}
