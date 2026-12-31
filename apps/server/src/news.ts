/**
 * The News page: fresh tech news (Hacker News, Lobsters and a few tech sites' feeds) and the
 * status of the platforms developers lean on (GitHub, the AI providers, clouds, registries).
 * Everything is public and keyless; answers are cached for a few minutes so the page and the
 * sidebar's alert dot can ask often without hammering anyone.
 */
import { lookup } from "node:dns/promises";
import type {
  NewsItem,
  NewsResult,
  NewsSource,
  PlatformIncident,
  PlatformStatus,
} from "@rigcode/contracts";

const TTL = 5 * 60_000;
const UA = "Rig (https://github.com/github-bishwajeet/rigcode)";

let fetcher: typeof fetch = (...a) => globalThis.fetch(...a);
/** The addresses a host name has (for the share-picture fetches, which go to any site). */
type HostLookup = (host: string) => Promise<string[]>;
const dnsLookup: HostLookup = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);
let hostLookup: HostLookup = dnsLookup;
/** Tests swap the network out (and with it name lookups, unless they pass their own). */
export function setNewsFetch(f: typeof fetch, lookupHost?: HostLookup) {
  fetcher = f;
  hostLookup = lookupHost ?? (async () => ["93.184.215.14"]);
  platformCache.clear();
  feedCache = null;
  pictures.clear();
}

async function get(url: string): Promise<Response> {
  const res = await fetcher(url, {
    headers: { "User-Agent": UA, Accept: "application/json, application/xml, text/xml, */*" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res;
}
const json = async <T>(url: string) => (await (await get(url)).json()) as T;
const text = async (url: string) => (await get(url)).text();

// ---------- News ----------

type Feed = { id: string; name: string; load: () => Promise<NewsItem[]> };

function decode(s: string): string {
  return (
    s
      .replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1")
      // A space, so "UTC</small><b>Resolved" doesn't run the words together.
      .replace(/<[^>]+>/g, " ")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(Number.parseInt(n, 16)))
      .replace(/&quot;/g, '"')
      .replace(/&apos;|&#039;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .trim()
  );
}

const tag = (xml: string, name: string) =>
  new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(xml)?.[1];

/** Web addresses Rig may fetch a page from to find its picture: not this computer or its network. */
function publicUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    return !(
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h.endsWith(".lan") ||
      !h.includes(".") ||
      /^[\d.]+$/.test(h) ||
      h.startsWith("[")
    );
  } catch {
    return false;
  }
}

const imageUrl = (u: string | undefined, base?: string): string | null => {
  if (!u) return null;
  try {
    const abs = new URL(decode(u), base).href;
    return /^https:\/\//.test(abs) ? abs : null;
  } catch {
    return null;
  }
};

/** The picture a feed entry carries: media tags, an image enclosure, else the first <img>. */
function feedImage(block: string): string | null {
  const b = block
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
  const media = /<media:content\b[^>]*>/gi;
  for (const m of b.match(media) ?? [])
    if (!/medium=["'](video|audio)/i.test(m) && !/type=["'](video|audio)/i.test(m)) {
      const u = imageUrl(/url=["']([^"']+)["']/i.exec(m)?.[1]);
      if (u) return u;
    }
  const found =
    /<media:thumbnail\b[^>]*url=["']([^"']+)["']/i.exec(b)?.[1] ??
    /<enclosure\b(?=[^>]*type=["']image\/)[^>]*url=["']([^"']+)["']/i.exec(b)?.[1] ??
    /<img\b[^>]*\ssrc=["']([^"']+)["']/i.exec(b)?.[1];
  return imageUrl(found);
}

/** A page's share picture (og:image, twitter:image). Exported for tests. */
export function pageImage(html: string, base: string): string | null {
  for (const meta of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const key = /(?:property|name)=["']([^"']+)["']/i.exec(meta)?.[1]?.toLowerCase();
    if (key !== "og:image" && key !== "og:image:url" && key !== "twitter:image") continue;
    const u = imageUrl(/content=["']([^"']+)["']/i.exec(meta)?.[1], base);
    if (u) return u;
  }
  return null;
}

/** Share pictures of linked pages, by page address, for a day. */
const pictures = new Map<string, { at: number; image: string | null }>();

/**
 * Whether an address is on this computer or a private network (loopback, RFC 1918, CGNAT,
 * link-local, unique-local, multicast…). Share pictures come from any headline's site, so a
 * headline must not be able to make Rig fetch from the router or a service on this computer.
 * Exported for tests.
 */
export function isPrivateAddress(ip: string): boolean {
  const v4 = (ip.startsWith("::ffff:") ? ip.slice(7) : ip).split(".").map(Number);
  if (v4.length === 4 && v4.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = v4 as [number, number, number, number];
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && v4[2] === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const h = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (!h.includes(":")) return true; // not an address at all: don't trust it
  return (
    h === "::" ||
    h === "::1" ||
    /^f[cd]/.test(h) || // fc00::/7 unique local
    /^fe[89ab]/.test(h) || // fe80::/10 link-local
    /^ff/.test(h) || // multicast
    /^::ffff:/.test(h) // mapped forms not caught above
  );
}

/** An https page on the public internet (checked again at every redirect). */
async function publicHttps(url: string): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || !publicUrl(url)) return false;
  const addrs = await hostLookup(u.hostname).catch(() => [] as string[]);
  return addrs.length > 0 && !addrs.some(isPrivateAddress);
}

const MAX_REDIRECTS = 3;

async function fetchPageImage(url: string): Promise<string | null> {
  const hit = pictures.get(url);
  if (hit && Date.now() - hit.at < 24 * 3600_000) return hit.image;
  let image: string | null = null;
  try {
    // Redirects are followed by hand, so each hop is checked like the first.
    let at = url;
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!(await publicHttps(at))) break;
      const r = await fetcher(at, {
        headers: { "User-Agent": UA, Accept: "text/html" },
        signal: AbortSignal.timeout(6_000),
        redirect: "manual",
      });
      const next = r.status >= 300 && r.status < 400 ? r.headers.get("location") : null;
      if (!next) {
        res = r;
        break;
      }
      void r.body?.cancel().catch(() => {});
      at = new URL(next, at).toString();
    }
    if (res?.ok && /html/i.test(res.headers.get("content-type") ?? "") && res.body) {
      // The share picture is in the <head>: read the start of the page only.
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let html = "";
      while (html.length < 300_000) {
        const { done, value } = await reader.read();
        if (done) break;
        html += dec.decode(value, { stream: true });
        if (/<\/head>/i.test(html)) break;
      }
      void reader.cancel().catch(() => {});
      image = pageImage(html, res.url || at);
    }
  } catch {
    /* no picture */
  }
  pictures.set(url, { at: Date.now(), image });
  if (pictures.size > 2000) pictures.delete(pictures.keys().next().value as string);
  return image;
}

/**
 * Gives headlines without a picture of their own the linked page's share picture. Waits a few
 * seconds at most; pictures found later land in the cached items for the next look.
 */
async function addPictures(items: NewsItem[]) {
  const todo = items.filter((i) => !i.image && publicUrl(i.url)).slice(0, 80);
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const item = todo[next++] as NewsItem;
      item.image = await fetchPageImage(item.url);
    }
  };
  const all = Promise.all(Array.from({ length: 8 }, worker));
  await Promise.race([all, new Promise((r) => setTimeout(r, 3_000).unref?.())]);
}

/** RSS 2.0 items or Atom entries, enough for a headline list. Exported for tests. */
export function parseFeed(xml: string, source: string): NewsItem[] {
  const out: NewsItem[] = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) ?? [];
  for (const b of blocks.slice(0, 30)) {
    const title = decode(tag(b, "title") ?? "");
    const link =
      decode(tag(b, "link") ?? "") ||
      /<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i.exec(b)?.[1] ||
      /<link[^>]*href=["']([^"']+)["']/i.exec(b)?.[1] ||
      "";
    const when = tag(b, "pubDate") ?? tag(b, "published") ?? tag(b, "updated") ?? tag(b, "dc:date");
    const at = when ? Date.parse(decode(when)) : Number.NaN;
    if (!title || !/^https?:\/\//.test(link)) continue;
    out.push({
      id: `${source}:${link}`,
      source,
      title,
      url: link,
      discussion: null,
      points: null,
      comments: null,
      image: feedImage(b),
      at: Number.isFinite(at) ? at : Date.now(),
    });
  }
  return out;
}

const FEEDS: Feed[] = [
  {
    id: "hn",
    name: "Hacker News",
    load: async () => {
      type Hit = {
        objectID: string;
        title: string;
        url: string | null;
        points: number;
        num_comments: number;
        created_at_i: number;
      };
      const r = await json<{ hits: Hit[] }>(
        "https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30",
      );
      return r.hits.map((h) => {
        const discussion = `https://news.ycombinator.com/item?id=${h.objectID}`;
        return {
          id: `hn:${h.objectID}`,
          source: "hn",
          title: h.title,
          url: h.url || discussion,
          discussion,
          points: h.points ?? null,
          comments: h.num_comments ?? null,
          image: null,
          at: h.created_at_i * 1000,
        };
      });
    },
  },
  {
    id: "lobsters",
    name: "Lobsters",
    load: async () => {
      type Story = {
        short_id: string;
        title: string;
        url: string;
        comments_url: string;
        score: number;
        comment_count: number;
        created_at: string;
      };
      const r = await json<Story[]>("https://lobste.rs/hottest.json");
      return r.slice(0, 25).map((s) => ({
        id: `lobsters:${s.short_id}`,
        source: "lobsters",
        title: s.title,
        url: s.url || s.comments_url,
        discussion: s.comments_url,
        points: s.score,
        comments: s.comment_count,
        image: null,
        at: Date.parse(s.created_at),
      }));
    },
  },
  {
    id: "verge",
    name: "The Verge",
    load: async () => parseFeed(await text("https://www.theverge.com/rss/tech/index.xml"), "verge"),
  },
  {
    id: "ars",
    name: "Ars Technica",
    load: async () =>
      parseFeed(await text("https://feeds.arstechnica.com/arstechnica/technology-lab"), "ars"),
  },
  {
    id: "techcrunch",
    name: "TechCrunch",
    load: async () => parseFeed(await text("https://techcrunch.com/feed/"), "techcrunch"),
  },
];

// ---------- Platform status ----------

type Impact = PlatformIncident["impact"];
type Group = PlatformStatus["group"];

/**
 * Every platform the News page can watch, and how to read its status page:
 * - statuspage: Atlassian Statuspage's /api/v2 (or a compatible one), optionally one component
 * - betterstack: Better Stack's /index.json
 * - instatus: Instatus's /summary.json
 * - rss: an incident feed (active ones are the recent items not marked resolved)
 * - google: Google's incidents.json (Cloud, Firebase, Workspace)
 */
type Source =
  | { kind: "statuspage"; component?: string }
  | { kind: "betterstack" }
  | { kind: "instatus" }
  | { kind: "rss"; feed: string; listedIsActive?: boolean }
  | { kind: "google"; feed: string }
  | { kind: "slack" }
  | { kind: "aws" };

type Platform = { id: string; name: string; group: Group; url: string; popular?: boolean } & {
  source: Source;
};

const sp = (component?: string): Source => ({ kind: "statuspage", component });
const bs: Source = { kind: "betterstack" };

export const PLATFORMS: Platform[] = [
  // AI
  {
    id: "openai",
    name: "OpenAI (ChatGPT, API)",
    group: "ai",
    url: "https://status.openai.com",
    source: sp(),
    popular: true,
  },
  {
    id: "claude",
    name: "Claude",
    group: "ai",
    url: "https://status.claude.com",
    source: sp(),
    popular: true,
  },
  {
    id: "cursor",
    name: "Cursor",
    group: "ai",
    url: "https://status.cursor.com",
    source: sp(),
    popular: true,
  },
  {
    id: "windsurf",
    name: "Windsurf",
    group: "ai",
    url: "https://status.windsurf.com",
    source: sp(),
  },
  { id: "mistral", name: "Mistral", group: "ai", url: "https://status.mistral.ai", source: sp() },
  { id: "groq", name: "Groq", group: "ai", url: "https://groqstatus.com", source: sp() },
  {
    id: "perplexity",
    name: "Perplexity",
    group: "ai",
    url: "https://status.perplexity.com",
    source: sp(),
  },
  { id: "cohere", name: "Cohere", group: "ai", url: "https://status.cohere.com", source: sp() },
  {
    id: "deepseek",
    name: "DeepSeek",
    group: "ai",
    url: "https://status.deepseek.com",
    source: { kind: "rss", feed: "https://status.deepseek.com/history.rss" },
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    group: "ai",
    url: "https://status.openrouter.ai",
    source: { kind: "rss", feed: "https://status.openrouter.ai/history.rss" },
  },
  {
    id: "huggingface",
    name: "Hugging Face",
    group: "ai",
    url: "https://status.huggingface.co",
    source: bs,
  },
  {
    id: "together",
    name: "Together AI",
    group: "ai",
    url: "https://status.together.ai",
    source: bs,
  },
  {
    id: "replicate",
    name: "Replicate",
    group: "ai",
    url: "https://www.cloudflarestatus.com",
    source: sp("Replicate"),
  },
  {
    id: "fal",
    name: "fal",
    group: "ai",
    url: "https://status.fal.ai",
    source: { kind: "instatus" },
  },
  { id: "modal", name: "Modal", group: "ai", url: "https://status.modal.com", source: bs },
  { id: "runpod", name: "Runpod", group: "ai", url: "https://uptime.runpod.io", source: bs },
  {
    id: "elevenlabs",
    name: "ElevenLabs",
    group: "ai",
    url: "https://status.elevenlabs.io",
    source: sp(),
  },
  {
    id: "deepgram",
    name: "Deepgram",
    group: "ai",
    url: "https://status.deepgram.com",
    source: sp(),
  },
  {
    id: "assemblyai",
    name: "AssemblyAI",
    group: "ai",
    url: "https://status.assemblyai.com",
    source: sp(),
  },
  {
    id: "stability",
    name: "Stability AI",
    group: "ai",
    url: "https://status.stability.ai",
    source: sp(),
  },
  { id: "runway", name: "Runway", group: "ai", url: "https://status.runwayml.com", source: sp() },
  {
    id: "pinecone",
    name: "Pinecone",
    group: "ai",
    url: "https://status.pinecone.io",
    source: sp(),
  },
  { id: "vapi", name: "Vapi", group: "ai", url: "https://status.vapi.ai", source: bs },
  { id: "lovable", name: "Lovable", group: "ai", url: "https://status.lovable.dev", source: sp() },
  { id: "bolt", name: "Bolt", group: "ai", url: "https://status.bolt.new", source: sp() },
  { id: "replit", name: "Replit", group: "ai", url: "https://status.replit.com", source: sp() },
  // Code and tools
  {
    id: "github",
    name: "GitHub",
    group: "dev",
    url: "https://www.githubstatus.com",
    source: sp(),
    popular: true,
  },
  {
    id: "gitlab",
    name: "GitLab",
    group: "dev",
    url: "https://status.gitlab.com",
    source: { kind: "rss", feed: "https://status.gitlab.com/pages/5b36dc6502d06804c08349f7/rss" },
  },
  {
    id: "bitbucket",
    name: "Bitbucket",
    group: "dev",
    url: "https://bitbucket.status.atlassian.com",
    source: sp(),
  },
  {
    id: "npm",
    name: "npm",
    group: "dev",
    url: "https://status.npmjs.org",
    source: sp(),
    popular: true,
  },
  { id: "pypi", name: "PyPI", group: "dev", url: "https://status.python.org", source: sp() },
  { id: "docker", name: "Docker", group: "dev", url: "https://www.dockerstatus.com", source: sp() },
  {
    id: "circleci",
    name: "CircleCI",
    group: "dev",
    url: "https://status.circleci.com",
    source: sp(),
  },
  {
    id: "buildkite",
    name: "Buildkite",
    group: "dev",
    url: "https://www.buildkitestatus.com",
    source: sp(),
  },
  {
    id: "travis",
    name: "Travis CI",
    group: "dev",
    url: "https://www.traviscistatus.com",
    source: sp(),
  },
  { id: "bitrise", name: "Bitrise", group: "dev", url: "https://status.bitrise.io", source: sp() },
  { id: "expo", name: "Expo", group: "dev", url: "https://status.expo.dev", source: sp() },
  { id: "codecov", name: "Codecov", group: "dev", url: "https://status.codecov.com", source: sp() },
  { id: "snyk", name: "Snyk", group: "dev", url: "https://status.snyk.io", source: sp() },
  { id: "sentry", name: "Sentry", group: "dev", url: "https://status.sentry.io", source: sp() },
  {
    id: "datadog",
    name: "Datadog",
    group: "dev",
    url: "https://status.datadoghq.com",
    source: { kind: "rss", feed: "https://status.datadoghq.com/history.rss" },
  },
  {
    id: "newrelic",
    name: "New Relic",
    group: "dev",
    url: "https://status.newrelic.com",
    source: sp(),
  },
  {
    id: "grafana",
    name: "Grafana Cloud",
    group: "dev",
    url: "https://status.grafana.com",
    source: sp(),
  },
  {
    id: "posthog",
    name: "PostHog",
    group: "dev",
    url: "https://www.posthogstatus.com",
    source: { kind: "rss", feed: "https://www.posthogstatus.com/feed.rss" },
  },
  {
    id: "launchdarkly",
    name: "LaunchDarkly",
    group: "dev",
    url: "https://status.launchdarkly.com",
    source: sp(),
  },
  { id: "postman", name: "Postman", group: "dev", url: "https://status.postman.com", source: sp() },
  { id: "jfrog", name: "JFrog", group: "dev", url: "https://status.jfrog.io", source: sp() },
  { id: "clerk", name: "Clerk", group: "dev", url: "https://status.clerk.com", source: sp() },
  {
    id: "codesandbox",
    name: "CodeSandbox",
    group: "dev",
    url: "https://status.codesandbox.io",
    source: bs,
  },
  {
    id: "trigger",
    name: "Trigger.dev",
    group: "dev",
    url: "https://status.trigger.dev",
    source: bs,
  },
  { id: "inngest", name: "Inngest", group: "dev", url: "https://status.inngest.com", source: sp() },
  {
    id: "temporal",
    name: "Temporal Cloud",
    group: "dev",
    url: "https://status.temporal.io",
    source: sp(),
  },
  // Cloud and hosting
  {
    id: "aws",
    name: "AWS",
    group: "cloud",
    url: "https://health.aws.amazon.com/health/status",
    source: { kind: "aws" },
    popular: true,
  },
  {
    id: "gcp",
    name: "Google Cloud",
    group: "cloud",
    url: "https://status.cloud.google.com",
    source: { kind: "google", feed: "https://status.cloud.google.com/incidents.json" },
    popular: true,
  },
  {
    id: "azure",
    name: "Azure",
    group: "cloud",
    url: "https://azure.status.microsoft",
    source: {
      kind: "rss",
      feed: "https://azure.status.microsoft/en-us/status/feed/",
      listedIsActive: true,
    },
    popular: true,
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    group: "cloud",
    url: "https://www.cloudflarestatus.com",
    source: sp(),
    popular: true,
  },
  {
    id: "vercel",
    name: "Vercel",
    group: "cloud",
    url: "https://www.vercel-status.com",
    source: sp(),
    popular: true,
  },
  {
    id: "netlify",
    name: "Netlify",
    group: "cloud",
    url: "https://www.netlifystatus.com",
    source: sp(),
  },
  { id: "render", name: "Render", group: "cloud", url: "https://status.render.com", source: sp() },
  { id: "fly", name: "Fly.io", group: "cloud", url: "https://status.flyio.net", source: sp() },
  {
    id: "digitalocean",
    name: "DigitalOcean",
    group: "cloud",
    url: "https://status.digitalocean.com",
    source: sp(),
  },
  {
    id: "linode",
    name: "Linode (Akamai Cloud)",
    group: "cloud",
    url: "https://status.linode.com",
    source: sp(),
  },
  {
    id: "akamai",
    name: "Akamai",
    group: "cloud",
    url: "https://www.akamaistatus.com",
    source: sp(),
  },
  {
    id: "firebase",
    name: "Firebase",
    group: "cloud",
    url: "https://status.firebase.google.com",
    source: { kind: "google", feed: "https://status.firebase.google.com/incidents.json" },
  },
  { id: "bunny", name: "bunny.net", group: "cloud", url: "https://status.bunny.net", source: sp() },
  {
    id: "cloudinary",
    name: "Cloudinary",
    group: "cloud",
    url: "https://status.cloudinary.com",
    source: sp(),
  },
  { id: "wasabi", name: "Wasabi", group: "cloud", url: "https://status.wasabi.com", source: sp() },
  { id: "mux", name: "Mux", group: "cloud", url: "https://status.mux.com", source: sp() },
  {
    id: "livekit",
    name: "LiveKit",
    group: "cloud",
    url: "https://status.livekit.io",
    source: sp(),
  },
  { id: "pusher", name: "Pusher", group: "cloud", url: "https://status.pusher.com", source: sp() },
  { id: "ably", name: "Ably", group: "cloud", url: "https://status.ably.com", source: sp() },
  // Databases
  {
    id: "supabase",
    name: "Supabase",
    group: "data",
    url: "https://status.supabase.com",
    source: sp(),
    popular: true,
  },
  {
    id: "mongodb",
    name: "MongoDB Atlas",
    group: "data",
    url: "https://status.mongodb.com",
    source: sp(),
  },
  {
    id: "planetscale",
    name: "PlanetScale",
    group: "data",
    url: "https://www.planetscalestatus.com",
    source: sp(),
  },
  {
    id: "upstash",
    name: "Upstash",
    group: "data",
    url: "https://status.upstash.com",
    source: sp(),
  },
  {
    id: "cockroach",
    name: "CockroachDB Cloud",
    group: "data",
    url: "https://status.cockroachlabs.cloud",
    source: sp(),
  },
  { id: "convex", name: "Convex", group: "data", url: "https://status.convex.dev", source: sp() },
  { id: "turso", name: "Turso", group: "data", url: "https://status.turso.tech", source: bs },
  {
    id: "elastic",
    name: "Elastic Cloud",
    group: "data",
    url: "https://status.elastic.co",
    source: sp(),
  },
  // Messaging
  {
    id: "slack",
    name: "Slack",
    group: "comms",
    url: "https://slack-status.com",
    source: { kind: "slack" },
    popular: true,
  },
  {
    id: "discord",
    name: "Discord",
    group: "comms",
    url: "https://discordstatus.com",
    source: sp(),
  },
  { id: "zoom", name: "Zoom", group: "comms", url: "https://www.zoomstatus.com", source: sp() },
  {
    id: "twilio",
    name: "Twilio (and SendGrid)",
    group: "comms",
    url: "https://status.twilio.com",
    source: sp(),
  },
  { id: "resend", name: "Resend", group: "comms", url: "https://resend-status.com", source: sp() },
  {
    id: "mailgun",
    name: "Mailgun",
    group: "comms",
    url: "https://status.mailgun.com",
    source: sp(),
  },
  // Work
  {
    id: "workspace",
    name: "Google Workspace",
    group: "work",
    url: "https://www.google.com/appsstatus/dashboard",
    source: { kind: "google", feed: "https://www.google.com/appsstatus/dashboard/incidents.json" },
  },
  {
    id: "jira",
    name: "Jira",
    group: "work",
    url: "https://jira-software.status.atlassian.com",
    source: sp(),
  },
  {
    id: "confluence",
    name: "Confluence",
    group: "work",
    url: "https://confluence.status.atlassian.com",
    source: sp(),
  },
  { id: "linear", name: "Linear", group: "work", url: "https://linearstatus.com", source: sp() },
  {
    id: "notion",
    name: "Notion",
    group: "work",
    url: "https://www.notion-status.com",
    source: sp(),
  },
  { id: "figma", name: "Figma", group: "work", url: "https://status.figma.com", source: sp() },
  { id: "asana", name: "Asana", group: "work", url: "https://status.asana.com", source: sp() },
  { id: "miro", name: "Miro", group: "work", url: "https://status.miro.com", source: sp() },
  { id: "canva", name: "Canva", group: "work", url: "https://www.canvastatus.com", source: sp() },
  {
    id: "dropbox",
    name: "Dropbox",
    group: "work",
    url: "https://status.dropbox.com",
    source: sp(),
  },
  {
    id: "hubspot",
    name: "HubSpot",
    group: "work",
    url: "https://status.hubspot.com",
    source: sp(),
  },
  { id: "framer", name: "Framer", group: "work", url: "https://www.framerstatus.com", source: bs },
  {
    id: "webflow",
    name: "Webflow",
    group: "work",
    url: "https://status.webflow.com",
    source: sp(),
  },
  {
    id: "mixpanel",
    name: "Mixpanel",
    group: "work",
    url: "https://www.mixpanelstatus.com",
    source: sp(),
  },
  {
    id: "segment",
    name: "Segment",
    group: "work",
    url: "https://status.segment.com",
    source: sp(),
  },
  // Payments and shops
  {
    id: "shopify",
    name: "Shopify",
    group: "commerce",
    url: "https://www.shopifystatus.com",
    source: sp(),
  },
  {
    id: "square",
    name: "Square",
    group: "commerce",
    url: "https://www.issquareup.com",
    source: sp(),
  },
  { id: "plaid", name: "Plaid", group: "commerce", url: "https://status.plaid.com", source: sp() },
  {
    id: "coinbase",
    name: "Coinbase",
    group: "commerce",
    url: "https://status.coinbase.com",
    source: sp(),
  },
  { id: "wix", name: "Wix", group: "commerce", url: "https://status.wix.com", source: sp() },
  {
    id: "squarespace",
    name: "Squarespace",
    group: "commerce",
    url: "https://status.squarespace.com",
    source: sp(),
  },
];

export const DEFAULT_PLATFORMS = PLATFORMS.filter((p) => p.popular).map((p) => p.id);

const RECENT = 48 * 3600_000;
const RANK: Record<Impact, number> = { none: 0, maintenance: 1, minor: 2, major: 3, critical: 4 };

function worst(list: PlatformIncident[]): Impact {
  return list.reduce<Impact>((w, i) => (RANK[i.impact] > RANK[w] ? i.impact : w), "none");
}

type Read = Pick<PlatformStatus, "impact" | "summary" | "active" | "recent">;

function allClear(active: PlatformIncident[], recent: PlatformIncident[] = []): Read {
  const impact = worst(active);
  return {
    impact,
    summary: active.length
      ? `${active.length} ongoing incident${active.length === 1 ? "" : "s"}`
      : "All Systems Operational",
    active,
    recent,
  };
}

type SpIncident = {
  id: string;
  name: string;
  status: string;
  impact: string;
  created_at: string;
  updated_at: string;
  resolved_at?: string | null;
  shortlink?: string;
  incident_updates?: { body: string }[];
  components?: { name: string }[];
};

function spIncident(i: SpIncident, page: string): PlatformIncident {
  const impact = (
    ["none", "minor", "major", "critical", "maintenance"].includes(i.impact) ? i.impact : "minor"
  ) as Impact;
  return {
    id: i.id,
    title: i.name,
    status: i.status,
    impact,
    startedAt: Date.parse(i.created_at),
    updatedAt: Date.parse(i.updated_at),
    resolvedAt: i.resolved_at ? Date.parse(i.resolved_at) : null,
    url: i.shortlink || `${page}/incidents/${i.id}`,
    update: i.incident_updates?.[0]?.body?.slice(0, 500) ?? null,
  };
}

const COMPONENT: Record<string, Impact> = {
  operational: "none",
  degraded_performance: "minor",
  partial_outage: "major",
  major_outage: "critical",
  under_maintenance: "maintenance",
};

async function statuspage(url: string, component?: string): Promise<Read> {
  const [summary, history] = await Promise.all([
    json<{
      status: { indicator: string; description: string };
      incidents?: SpIncident[];
      components?: { name: string; status: string }[];
    }>(`${url}/api/v2/summary.json`),
    json<{ incidents?: SpIncident[] }>(`${url}/api/v2/incidents.json`).catch(() => ({
      incidents: [] as SpIncident[],
    })),
  ]);
  // One service on someone else's page (Replicate on Cloudflare's).
  const about = (i: SpIncident) =>
    !component ||
    (i.components ?? []).some((c) => c.name.toLowerCase() === component.toLowerCase());
  const active = (summary.incidents ?? []).filter(about).map((i) => spIncident(i, url));
  const recent = (history.incidents ?? [])
    .filter((i) => ["resolved", "postmortem"].includes(i.status) && about(i))
    .map((i) => spIncident(i, url))
    .filter((i) => Date.now() - (i.resolvedAt ?? i.updatedAt) < RECENT);
  if (component) {
    const c = summary.components?.find((x) => x.name.toLowerCase() === component.toLowerCase());
    const impact = c ? (COMPONENT[c.status] ?? "minor") : worst(active);
    return {
      impact: RANK[impact] >= RANK[worst(active)] ? impact : worst(active),
      summary: impact === "none" ? "All Systems Operational" : (c?.status ?? "").replace(/_/g, " "),
      active,
      recent,
    };
  }
  const indicator = summary.status.indicator as Impact;
  return {
    impact: RANK[indicator] !== undefined ? indicator : worst(active),
    summary: summary.status.description,
    active,
    recent,
  };
}

async function betterstack(url: string): Promise<Read> {
  type Item = { id: string; type: string; attributes: Record<string, unknown> };
  const r = await json<{
    data: { attributes: { aggregate_state: string } };
    included?: Item[];
  }>(`${url}/index.json`);
  const reports = (r.included ?? []).filter((i) => i.type === "status_report");
  const conv = (i: Item): PlatformIncident => {
    const a = i.attributes as {
      title?: string;
      aggregate_state?: string;
      starts_at?: string;
      ends_at?: string | null;
      report_type?: string;
    };
    const state = a.aggregate_state ?? "degraded";
    return {
      id: i.id,
      title: a.title ?? "Incident",
      status:
        state === "resolved"
          ? "resolved"
          : a.report_type === "maintenance"
            ? "maintenance"
            : "ongoing",
      impact:
        state === "downtime"
          ? "major"
          : state === "maintenance"
            ? "maintenance"
            : state === "resolved"
              ? "none"
              : "minor",
      startedAt: Date.parse(a.starts_at ?? "") || Date.now(),
      updatedAt: Date.parse(a.ends_at ?? a.starts_at ?? "") || Date.now(),
      resolvedAt: a.ends_at ? Date.parse(a.ends_at) : null,
      url,
      update: null,
    };
  };
  const all = reports.map(conv);
  const active = all.filter((i) => i.status !== "resolved" && !i.resolvedAt);
  const recent = all.filter((i) => i.resolvedAt && Date.now() - i.resolvedAt < RECENT);
  const state = r.data.attributes.aggregate_state;
  const impact: Impact =
    state === "downtime"
      ? "major"
      : state === "degraded"
        ? "minor"
        : state === "maintenance"
          ? "maintenance"
          : worst(active);
  return { ...allClear(active, recent), impact };
}

async function instatus(url: string): Promise<Read> {
  type Inc = {
    id?: string;
    name?: string;
    started?: string;
    status?: string;
    impact?: string;
    url?: string;
  };
  const r = await json<{
    page: { status: string };
    activeIncidents?: Inc[];
    activeMaintenances?: Inc[];
  }>(`${url}/summary.json`);
  const conv = (i: Inc, maintenance = false): PlatformIncident => ({
    id: i.id ?? i.name ?? "incident",
    title: i.name ?? "Incident",
    status: (i.status ?? "ongoing").toLowerCase(),
    impact: maintenance ? "maintenance" : /major|outage/i.test(i.impact ?? "") ? "major" : "minor",
    startedAt: Date.parse(i.started ?? "") || Date.now(),
    updatedAt: Date.parse(i.started ?? "") || Date.now(),
    resolvedAt: null,
    url: i.url ?? url,
    update: null,
  });
  const active = [
    ...(r.activeIncidents ?? []).map((i) => conv(i)),
    ...(r.activeMaintenances ?? []).map((i) => conv(i, true)),
  ];
  const s = r.page.status;
  const impact: Impact =
    s === "MAJOROUTAGE"
      ? "major"
      : s === "HASISSUES" || s === "PARTIALOUTAGE"
        ? "minor"
        : s === "UNDERMAINTENANCE"
          ? "maintenance"
          : worst(active);
  return { ...allClear(active), impact };
}

const STAGE = [
  "scheduled",
  "investigating",
  "identified",
  "in progress",
  "verifying",
  "monitoring",
];

/** An incident feed: items not marked resolved from the last three days are ongoing. */
async function rss(feed: string, page: string, listedIsActive = false): Promise<Read> {
  const xml = await text(feed);
  const items = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  const all = items.slice(0, 30).map<PlatformIncident>((b) => {
    const title = decode(tag(b, "title") ?? "Incident");
    const link = decode(tag(b, "link") ?? "") || page;
    // Escaped HTML comes back as tags after decoding; drop those too.
    const body = decode(tag(b, "description") ?? "").replace(/<[^>]+>/g, " ");
    const at = Date.parse(decode(tag(b, "pubDate") ?? "")) || Date.now();
    // Feeds that list every update: "Investigating - …", "Resolved - …".
    const labels = [
      ...body.matchAll(
        /\b(Investigating|Identified|Monitoring|Resolved|Completed|Verifying|Scheduled|In progress)\s+-/g,
      ),
    ];
    // Some feeds list updates newest first, others oldest first: any "Resolved" settles it.
    const said = labels.map((l) => l[1]?.toLowerCase() ?? "");
    const status =
      said.find((l) => l === "resolved" || l === "completed") ??
      // Incidents move forward, so the furthest stage is the current one either way.
      [...said].sort((x, y) => STAGE.indexOf(y) - STAGE.indexOf(x))[0] ??
      /Status:\s*([A-Za-z ]+?)(?:\s{2,}|[.\n]|Affected|$)/i.exec(body)?.[1]?.trim().toLowerCase() ??
      (/\b(resolved|completed)\b/i.test(`${title} ${body.slice(0, 300)}`) ? "resolved" : "ongoing");
    const resolved = !listedIsActive && /resolved|completed|postmortem/.test(status);
    return {
      id: link,
      title,
      status: resolved ? "resolved" : status,
      impact: /outage|unavailable|down\b/i.test(title) ? "major" : "minor",
      startedAt: at,
      updatedAt: at,
      resolvedAt: resolved ? at : null,
      url: link,
      update: body.replace(/\s+/g, " ").slice(0, 500) || null,
    };
  });
  const active = all.filter(
    (i) => !i.resolvedAt && (listedIsActive || Date.now() - i.updatedAt < 3 * 86_400_000),
  );
  const recent = all.filter((i) => i.resolvedAt && Date.now() - i.resolvedAt < RECENT);
  return allClear(active, recent);
}

async function slackStatusPage(): Promise<Read> {
  type SlackIncident = {
    id: number;
    title: string;
    type: "incident" | "notice" | "outage";
    status: string;
    url: string;
    date_created: string;
    date_updated: string;
  };
  const r = await json<{ status: string; active_incidents: SlackIncident[] }>(
    "https://slack-status.com/api/v2.0.0/current",
  );
  const active = r.active_incidents.map<PlatformIncident>((i) => ({
    id: String(i.id),
    title: i.title,
    status: i.status,
    impact: i.type === "outage" ? "major" : i.type === "incident" ? "minor" : "none",
    startedAt: Date.parse(i.date_created),
    updatedAt: Date.parse(i.date_updated),
    resolvedAt: null,
    url: i.url,
    update: null,
  }));
  const impact = worst(active);
  return {
    impact,
    summary: impact === "none" ? "All Systems Operational" : "Having trouble",
    active,
    recent: [],
  };
}

async function google(feed: string, page: string): Promise<Read> {
  type GIncident = {
    id: string;
    external_desc: string;
    begin: string;
    end?: string | null;
    modified: string;
    severity: "low" | "medium" | "high";
    uri: string;
    most_recent_update?: { text?: string; status?: string };
  };
  const list = await json<GIncident[]>(feed);
  const conv = (i: GIncident): PlatformIncident => ({
    id: i.id,
    title: i.external_desc.replace(/^\*\*Title\*\*\s*/i, "").split("\n")[0] ?? "Incident",
    status: i.end ? "resolved" : (i.most_recent_update?.status ?? "ongoing").toLowerCase(),
    impact: i.severity === "high" ? "major" : i.severity === "medium" ? "minor" : "none",
    startedAt: Date.parse(i.begin),
    updatedAt: Date.parse(i.modified),
    resolvedAt: i.end ? Date.parse(i.end) : null,
    url: `${page}/${i.uri}`,
    update: i.most_recent_update?.text?.slice(0, 500) ?? null,
  });
  return allClear(
    list.filter((i) => !i.end).map(conv),
    list.filter((i) => i.end && Date.now() - Date.parse(i.end) < RECENT).map(conv),
  );
}

async function aws(): Promise<Read> {
  type AwsEvent = {
    date: string;
    arn: string;
    region_name: string;
    status: string;
    service_name: string;
    summary: string;
    event_log?: { timestamp: number; message: string; status: number }[];
  };
  // AWS serves this as UTF-16.
  const buf = new Uint8Array(
    await (await get("https://health.aws.amazon.com/public/currentevents")).arrayBuffer(),
  );
  const be = (buf[0] === 0xfe && buf[1] === 0xff) || buf[0] === 0;
  const le = (buf[0] === 0xff && buf[1] === 0xfe) || (!be && buf[1] === 0);
  const body = new TextDecoder(be ? "utf-16be" : le ? "utf-16le" : "utf-8")
    .decode(buf)
    .replace(/^\uFEFF/, "");
  const events = body.trim() ? (JSON.parse(body) as AwsEvent[]) : [];
  return allClear(
    events.map<PlatformIncident>((e) => {
      const last = e.event_log?.at(-1);
      const level = Number(e.status);
      return {
        id: e.arn,
        title: `${e.service_name} (${e.region_name}): ${e.summary}`,
        status: "ongoing",
        impact: level >= 3 ? "major" : level === 2 ? "minor" : "none",
        startedAt: Number(e.date) * 1000,
        updatedAt: last ? last.timestamp * 1000 : Number(e.date) * 1000,
        resolvedAt: null,
        url: "https://health.aws.amazon.com/health/status",
        update: last?.message?.slice(0, 500) ?? null,
      };
    }),
  );
}

function read(p: Platform): Promise<Read> {
  const s = p.source;
  switch (s.kind) {
    case "statuspage":
      return statuspage(p.url, s.component);
    case "betterstack":
      return betterstack(p.url);
    case "instatus":
      return instatus(p.url);
    case "rss":
      return rss(s.feed, p.url, s.listedIsActive);
    case "google":
      return google(s.feed, p.url);
    case "slack":
      return slackStatusPage();
    case "aws":
      return aws();
  }
}

// ---------- Cached ----------

const platformCache = new Map<string, { at: number; value: PlatformStatus }>();
let feedCache: { at: number; items: NewsItem[]; sources: NewsSource[] } | null = null;

async function platformStatus(p: Platform, refresh: boolean): Promise<PlatformStatus> {
  const hit = platformCache.get(p.id);
  if (!refresh && hit && Date.now() - hit.at < TTL) return hit.value;
  const base = { id: p.id, name: p.name, url: p.url, group: p.group };
  let value: PlatformStatus;
  try {
    value = { ...base, ...(await read(p)), error: null };
  } catch (e) {
    value = {
      ...base,
      impact: "none",
      summary: "Couldn't check",
      active: [],
      recent: [],
      error: (e as Error).message,
    };
  }
  platformCache.set(p.id, { at: Date.now(), value });
  return value;
}

async function feeds(refresh: boolean) {
  if (!refresh && feedCache && Date.now() - feedCache.at < TTL) return feedCache;
  const sources: NewsSource[] = [];
  const lists = await Promise.all(
    FEEDS.map(async (f) => {
      try {
        const items = await f.load();
        sources.push({ id: f.id, name: f.name, ok: true, error: null });
        return items;
      } catch (e) {
        sources.push({ id: f.id, name: f.name, ok: false, error: (e as Error).message });
        return [];
      }
    }),
  );
  sources.sort(
    (a, b) => FEEDS.findIndex((f) => f.id === a.id) - FEEDS.findIndex((f) => f.id === b.id),
  );
  const items = lists.flat().sort((a, b) => b.at - a.at);
  await addPictures(items);
  feedCache = { at: Date.now(), items, sources };
  return feedCache;
}

let inflight: Promise<NewsResult> | null = null;
let inflightKey = "";

/** Headlines, and the status of the platforms asked for (the popular ones by default). */
export async function getNews(
  opts: { refresh?: boolean; platforms?: string[] } | boolean = {},
): Promise<NewsResult> {
  const o = typeof opts === "boolean" ? { refresh: opts } : opts;
  const ids = new Set(o.platforms ?? DEFAULT_PLATFORMS);
  const key = `${o.refresh ? 1 : 0}:${[...ids].sort().join(",")}`;
  if (inflight && inflightKey === key) return inflight;
  inflightKey = key;
  inflight = (async () => {
    const [f, platforms] = await Promise.all([
      feeds(Boolean(o.refresh)),
      Promise.all(
        PLATFORMS.filter((p) => ids.has(p.id)).map((p) => platformStatus(p, Boolean(o.refresh))),
      ),
    ]);
    return {
      at: Date.now(),
      items: f.items,
      sources: f.sources,
      platforms,
      catalog: PLATFORMS.map((p) => ({
        id: p.id,
        name: p.name,
        group: p.group,
        popular: Boolean(p.popular),
      })),
      defaults: DEFAULT_PLATFORMS,
    };
  })().finally(() => {
    inflight = null;
  });
  return inflight;
}
