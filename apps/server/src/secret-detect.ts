import { SECRET_NAME } from "./guard.js";

/**
 * Finds API keys, tokens and credentials in a message the person wrote, so Rig can save them in
 * its vault and send the agent `$NAME` instead. Precise on purpose: well-known prefixes, a
 * `NAME=value` line whose name says it's a secret, or a key right after the service's name
 * ("my vercel token is …"). Text with no such sign (hashes, commit ids, UUIDs, base64 in code)
 * is left alone: a missed key is masked as before, a wrong catch would change what they wrote.
 */

export type FoundSecret = {
  /** Where the value is in the text. */
  start: number;
  end: number;
  value: string;
  /** Env-var style name agents use it by. */
  name: string;
  service: string;
  note?: string;
};

type Service = {
  service: string;
  /** How the person names it in a sentence. */
  words: RegExp;
  /** Name for "token", "key" and other kinds of secret, when it's said. */
  token: string;
  key?: string;
  secret?: string;
  password?: string;
  dsn?: string;
};

/** Services by how people mention them; the first that matches near a key names it. */
const SERVICES: Service[] = [
  {
    service: "Cloudflare",
    words: /\b(?:cloudflare|wrangler|cf)\b/i,
    token: "CLOUDFLARE_API_TOKEN",
    key: "CLOUDFLARE_API_TOKEN",
  },
  {
    service: "AWS",
    words: /\b(?:aws|amazon web services)\b/i,
    token: "AWS_SESSION_TOKEN",
    key: "AWS_SECRET_ACCESS_KEY",
    secret: "AWS_SECRET_ACCESS_KEY",
  },
  {
    service: "Google Play",
    words: /\b(?:google play|play store|play console)\b/i,
    token: "GOOGLE_PLAY_TOKEN",
    key: "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON",
  },
  {
    service: "Firebase",
    words: /\bfirebase\b/i,
    token: "FIREBASE_TOKEN",
    key: "FIREBASE_API_KEY",
  },
  {
    service: "Gemini",
    words: /\b(?:gemini|google ai studio|ai studio)\b/i,
    token: "GEMINI_API_KEY",
    key: "GEMINI_API_KEY",
  },
  {
    service: "Google Cloud",
    words: /\b(?:gcp|google cloud|gcloud|google)\b/i,
    token: "GOOGLE_ACCESS_TOKEN",
    key: "GOOGLE_API_KEY",
    secret: "GOOGLE_CLIENT_SECRET",
  },
  {
    service: "PostHog",
    words: /\bpost\s?hog\b/i,
    token: "POSTHOG_API_KEY",
    key: "POSTHOG_API_KEY",
  },
  {
    service: "Sentry",
    words: /\bsentry\b/i,
    token: "SENTRY_AUTH_TOKEN",
    key: "SENTRY_AUTH_TOKEN",
    dsn: "SENTRY_DSN",
  },
  { service: "GitHub", words: /\bgit\s?hub\b|\bgh\b/i, token: "GITHUB_TOKEN" },
  { service: "GitLab", words: /\bgit\s?lab\b/i, token: "GITLAB_TOKEN" },
  {
    service: "Bitbucket",
    words: /\bbitbucket\b/i,
    token: "BITBUCKET_TOKEN",
    password: "BITBUCKET_APP_PASSWORD",
  },
  {
    service: "OpenAI",
    words: /\bopen\s?ai\b|\bchatgpt\b/i,
    token: "OPENAI_API_KEY",
    key: "OPENAI_API_KEY",
  },
  {
    service: "Anthropic",
    words: /\banthropic\b|\bclaude\b/i,
    token: "ANTHROPIC_API_KEY",
    key: "ANTHROPIC_API_KEY",
  },
  { service: "OpenRouter", words: /\bopen\s?router\b/i, token: "OPENROUTER_API_KEY" },
  { service: "DeepSeek", words: /\bdeep\s?seek\b/i, token: "DEEPSEEK_API_KEY" },
  { service: "Mistral", words: /\bmistral\b/i, token: "MISTRAL_API_KEY" },
  { service: "Cohere", words: /\bcohere\b/i, token: "COHERE_API_KEY" },
  { service: "Groq", words: /\bgroq\b/i, token: "GROQ_API_KEY" },
  { service: "xAI", words: /\bxai\b|\bgrok\b/i, token: "XAI_API_KEY" },
  { service: "Perplexity", words: /\bperplexity\b/i, token: "PERPLEXITY_API_KEY" },
  { service: "Hugging Face", words: /\bhugging\s?face\b|\bhf\b/i, token: "HF_TOKEN" },
  { service: "Replicate", words: /\breplicate\b/i, token: "REPLICATE_API_TOKEN" },
  { service: "ElevenLabs", words: /\beleven\s?labs\b/i, token: "ELEVENLABS_API_KEY" },
  { service: "Clerk", words: /\bclerk\b/i, token: "CLERK_SECRET_KEY" },
  {
    service: "Stripe",
    words: /\bstripe\b/i,
    token: "STRIPE_SECRET_KEY",
    secret: "STRIPE_SECRET_KEY",
  },
  { service: "Slack", words: /\bslack\b/i, token: "SLACK_BOT_TOKEN" },
  { service: "Discord", words: /\bdiscord\b/i, token: "DISCORD_TOKEN" },
  { service: "Telegram", words: /\btelegram\b/i, token: "TELEGRAM_BOT_TOKEN" },
  { service: "Vercel", words: /\bvercel\b/i, token: "VERCEL_TOKEN" },
  { service: "Netlify", words: /\bnetlify\b/i, token: "NETLIFY_AUTH_TOKEN" },
  { service: "Fly.io", words: /\bfly(?:\.io|ctl)?\b/i, token: "FLY_API_TOKEN" },
  { service: "Railway", words: /\brailway\b/i, token: "RAILWAY_TOKEN" },
  {
    service: "Render",
    words: /\brender\.com\b|\brender\s+(?:api|deploy)\b/i,
    token: "RENDER_API_KEY",
  },
  { service: "Heroku", words: /\bheroku\b/i, token: "HEROKU_API_KEY" },
  { service: "DigitalOcean", words: /\bdigital\s?ocean\b|\bdoctl\b/i, token: "DIGITALOCEAN_TOKEN" },
  { service: "Expo", words: /\bexpo\b/i, token: "EXPO_TOKEN" },
  {
    service: "Datadog",
    words: /\bdata\s?dog\b/i,
    token: "DD_API_KEY",
    key: "DD_API_KEY",
  },
  { service: "New Relic", words: /\bnew\s?relic\b/i, token: "NEW_RELIC_API_KEY" },
  { service: "Grafana", words: /\bgrafana\b/i, token: "GRAFANA_TOKEN" },
  { service: "Mailgun", words: /\bmailgun\b/i, token: "MAILGUN_API_KEY" },
  { service: "SendGrid", words: /\bsend\s?grid\b/i, token: "SENDGRID_API_KEY" },
  { service: "Resend", words: /\bresend\b/i, token: "RESEND_API_KEY" },
  { service: "Postmark", words: /\bpostmark\b/i, token: "POSTMARK_SERVER_TOKEN" },
  {
    service: "Twilio",
    words: /\btwilio\b/i,
    token: "TWILIO_AUTH_TOKEN",
    key: "TWILIO_API_KEY",
    secret: "TWILIO_API_SECRET",
  },
  {
    service: "Supabase",
    words: /\bsupabase\b/i,
    token: "SUPABASE_ACCESS_TOKEN",
    key: "SUPABASE_SERVICE_ROLE_KEY",
    secret: "SUPABASE_SECRET_KEY",
  },
  { service: "Neon", words: /\bneon\b/i, token: "NEON_API_KEY" },
  {
    service: "PlanetScale",
    words: /\bplanet\s?scale\b|\bpscale\b/i,
    token: "PLANETSCALE_TOKEN",
    password: "PLANETSCALE_PASSWORD",
  },
  { service: "Turso", words: /\bturso\b/i, token: "TURSO_AUTH_TOKEN" },
  { service: "Upstash", words: /\bupstash\b/i, token: "UPSTASH_REDIS_REST_TOKEN" },
  {
    service: "MongoDB",
    words: /\bmongo(?:db)?\b/i,
    token: "MONGODB_API_KEY",
    password: "MONGODB_PASSWORD",
  },
  { service: "Pinecone", words: /\bpinecone\b/i, token: "PINECONE_API_KEY" },
  { service: "Algolia", words: /\balgolia\b/i, token: "ALGOLIA_API_KEY" },
  { service: "Doppler", words: /\bdoppler\b/i, token: "DOPPLER_TOKEN" },
  { service: "npm", words: /\bnpm\b/i, token: "NPM_TOKEN" },
  {
    service: "Docker",
    words: /\bdocker(?:\s?hub)?\b/i,
    token: "DOCKER_TOKEN",
    password: "DOCKER_PASSWORD",
  },
  { service: "Linear", words: /\blinear\b/i, token: "LINEAR_API_KEY" },
  { service: "Notion", words: /\bnotion\b/i, token: "NOTION_TOKEN" },
  { service: "Jira", words: /\bjira\b|\batlassian\b|\bconfluence\b/i, token: "JIRA_API_TOKEN" },
  { service: "Figma", words: /\bfigma\b/i, token: "FIGMA_TOKEN" },
  { service: "Shopify", words: /\bshopify\b/i, token: "SHOPIFY_ACCESS_TOKEN" },
  { service: "Mapbox", words: /\bmapbox\b/i, token: "MAPBOX_TOKEN" },
  { service: "Cloudinary", words: /\bcloudinary\b/i, token: "CLOUDINARY_API_SECRET" },
  { service: "Tavily", words: /\btavily\b/i, token: "TAVILY_API_KEY" },
  { service: "Firecrawl", words: /\bfirecrawl\b/i, token: "FIRECRAWL_API_KEY" },
  { service: "LangSmith", words: /\blang\s?smith\b|\blangchain\b/i, token: "LANGSMITH_API_KEY" },
  { service: "App Store Connect", words: /\bapp store connect\b/i, token: "APP_STORE_CONNECT_KEY" },
  { service: "Terraform", words: /\bterraform\b/i, token: "TF_TOKEN" },
];

/** Formats only one service issues. `name` is the variable; `service` what Settings shows. */
type Format = {
  re: RegExp;
  service: string;
  name: string;
  /** Other services that issue the same format, picked when named just before it. */
  alt?: string[];
};

const FORMATS: Format[] = [
  { re: /\bgithub_pat_[A-Za-z0-9_]{40,}/g, service: "GitHub", name: "GITHUB_TOKEN" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, service: "GitHub", name: "GITHUB_TOKEN" },
  { re: /\bglpat-[A-Za-z0-9_-]{20,}/g, service: "GitLab", name: "GITLAB_TOKEN" },
  { re: /\bATBB[A-Za-z0-9]{28,}\b/g, service: "Bitbucket", name: "BITBUCKET_APP_PASSWORD" },
  {
    re: /\bsk-ant-oat\d{2}-[A-Za-z0-9_-]{40,}/g,
    service: "Anthropic",
    name: "CLAUDE_CODE_OAUTH_TOKEN",
  },
  {
    re: /\bsk-ant-(?:api\d{2}-|admin\d{2}-)?[A-Za-z0-9_-]{40,}/g,
    service: "Anthropic",
    name: "ANTHROPIC_API_KEY",
  },
  { re: /\bsk-or-v1-[a-f0-9]{64}\b/g, service: "OpenRouter", name: "OPENROUTER_API_KEY" },
  {
    re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{40,}/g,
    service: "OpenAI",
    name: "OPENAI_API_KEY",
  },
  {
    re: /\bsk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20}\b/g,
    service: "OpenAI",
    name: "OPENAI_API_KEY",
  },
  {
    re: /\bsk-[A-Za-z0-9]{32,}\b/g,
    service: "OpenAI",
    name: "OPENAI_API_KEY",
    alt: ["DeepSeek", "Mistral", "Cohere", "Perplexity", "OpenRouter", "Groq", "xAI"],
  },
  { re: /\bxai-[A-Za-z0-9]{40,}\b/g, service: "xAI", name: "XAI_API_KEY" },
  { re: /\bgsk_[A-Za-z0-9]{40,}\b/g, service: "Groq", name: "GROQ_API_KEY" },
  { re: /\bpplx-[A-Za-z0-9]{40,}\b/g, service: "Perplexity", name: "PERPLEXITY_API_KEY" },
  { re: /\bhf_[A-Za-z0-9]{30,}\b/g, service: "Hugging Face", name: "HF_TOKEN" },
  { re: /\br8_[A-Za-z0-9]{30,}\b/g, service: "Replicate", name: "REPLICATE_API_TOKEN" },
  { re: /\bsk_[a-f0-9]{48}\b/g, service: "ElevenLabs", name: "ELEVENLABS_API_KEY" },
  {
    re: /\bsk_(?:live|test)_[A-Za-z0-9]{20,}\b/g,
    service: "Stripe",
    name: "STRIPE_SECRET_KEY",
    alt: ["Clerk"],
  },
  {
    re: /\brk_(?:live|test)_[A-Za-z0-9]{20,}\b/g,
    service: "Stripe",
    name: "STRIPE_RESTRICTED_KEY",
  },
  { re: /\bwhsec_[A-Za-z0-9+/=]{24,}/g, service: "Stripe", name: "STRIPE_WEBHOOK_SECRET" },
  { re: /\bxoxb-[A-Za-z0-9-]{20,}/g, service: "Slack", name: "SLACK_BOT_TOKEN" },
  { re: /\bxox[aprs]-[A-Za-z0-9-]{20,}/g, service: "Slack", name: "SLACK_USER_TOKEN" },
  { re: /\bxapp-\d-[A-Za-z0-9-]{20,}/g, service: "Slack", name: "SLACK_APP_TOKEN" },
  {
    re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g,
    service: "Slack",
    name: "SLACK_WEBHOOK_URL",
  },
  {
    re: /https:\/\/(?:discord|discordapp)\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{40,}/g,
    service: "Discord",
    name: "DISCORD_WEBHOOK_URL",
  },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, service: "AWS", name: "AWS_ACCESS_KEY_ID" },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, service: "Google Cloud", name: "GOOGLE_API_KEY" },
  { re: /\bGOCSPX-[A-Za-z0-9_-]{28}\b/g, service: "Google Cloud", name: "GOOGLE_CLIENT_SECRET" },
  { re: /\bya29\.[A-Za-z0-9_-]{60,}/g, service: "Google Cloud", name: "GOOGLE_ACCESS_TOKEN" },
  { re: /\bnpm_[A-Za-z0-9]{36}\b/g, service: "npm", name: "NPM_TOKEN" },
  { re: /\bphx_[A-Za-z0-9]{30,}\b/g, service: "PostHog", name: "POSTHOG_PERSONAL_API_KEY" },
  { re: /\bphc_[A-Za-z0-9]{30,}\b/g, service: "PostHog", name: "POSTHOG_API_KEY" },
  { re: /\bsntrys_[A-Za-z0-9+/=_-]{50,}/g, service: "Sentry", name: "SENTRY_AUTH_TOKEN" },
  { re: /\bsntryu_[a-f0-9]{64}\b/g, service: "Sentry", name: "SENTRY_AUTH_TOKEN" },
  {
    re: /https:\/\/[a-f0-9]{32}(?::[a-f0-9]{32})?@o?\d*\.?ingest(?:\.[a-z]{2})?\.sentry\.io\/\d+/g,
    service: "Sentry",
    name: "SENTRY_DSN",
  },
  { re: /\bsbp_[a-f0-9]{40}\b/g, service: "Supabase", name: "SUPABASE_ACCESS_TOKEN" },
  { re: /\bsb_secret_[A-Za-z0-9_-]{20,}/g, service: "Supabase", name: "SUPABASE_SECRET_KEY" },
  { re: /\bSK[0-9a-f]{32}\b/g, service: "Twilio", name: "TWILIO_API_KEY" },
  {
    re: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
    service: "SendGrid",
    name: "SENDGRID_API_KEY",
  },
  {
    re: /\bre_(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Z])[A-Za-z0-9_]{24,}\b/g,
    service: "Resend",
    name: "RESEND_API_KEY",
  },
  { re: /\blin_(?:api|oauth)_[A-Za-z0-9]{30,}\b/g, service: "Linear", name: "LINEAR_API_KEY" },
  { re: /\bntn_[A-Za-z0-9]{40,}\b/g, service: "Notion", name: "NOTION_TOKEN" },
  { re: /\bsecret_[A-Za-z0-9]{43}\b/g, service: "Notion", name: "NOTION_TOKEN" },
  { re: /\bATATT3[A-Za-z0-9_=-]{100,}/g, service: "Jira", name: "JIRA_API_TOKEN" },
  { re: /\bdop_v1_[a-f0-9]{64}\b/g, service: "DigitalOcean", name: "DIGITALOCEAN_TOKEN" },
  {
    re: /\bdp\.(?:st|pt|sa|ct|scim|audit)\.[A-Za-z0-9_.-]{30,}/g,
    service: "Doppler",
    name: "DOPPLER_TOKEN",
  },
  { re: /\bkey-[a-f0-9]{32}\b/g, service: "Mailgun", name: "MAILGUN_API_KEY" },
  { re: /\bpscale_pw_[A-Za-z0-9_.-]{30,}/g, service: "PlanetScale", name: "PLANETSCALE_PASSWORD" },
  {
    re: /\bpscale_(?:tkn|oauth)_[A-Za-z0-9_.-]{30,}/g,
    service: "PlanetScale",
    name: "PLANETSCALE_TOKEN",
  },
  { re: /\bnapi_[a-z0-9]{60,}\b/g, service: "Neon", name: "NEON_API_KEY" },
  { re: /\bfo1_[A-Za-z0-9_-]{30,}/g, service: "Fly.io", name: "FLY_API_TOKEN" },
  { re: /\bFlyV1 fm\d_[A-Za-z0-9_,+/=-]{40,}/g, service: "Fly.io", name: "FLY_API_TOKEN" },
  { re: /\bnfp_[A-Za-z0-9]{36,}\b/g, service: "Netlify", name: "NETLIFY_AUTH_TOKEN" },
  { re: /\bdckr_pat_[A-Za-z0-9_-]{24,}/g, service: "Docker", name: "DOCKER_TOKEN" },
  { re: /\bPMAK-[a-f0-9]{24}-[a-f0-9]{34}\b/g, service: "Postman", name: "POSTMAN_API_KEY" },
  { re: /\bfigd_[A-Za-z0-9_-]{30,}/g, service: "Figma", name: "FIGMA_TOKEN" },
  { re: /\bshp(?:at|ss|ca|pa)_[a-f0-9]{32}\b/g, service: "Shopify", name: "SHOPIFY_ACCESS_TOKEN" },
  {
    re: /\bsk\.eyJ[A-Za-z0-9_-]{40,}\.[A-Za-z0-9_-]{10,}/g,
    service: "Mapbox",
    name: "MAPBOX_SECRET_TOKEN",
  },
  { re: /\b[A-Za-z0-9]{14}\.atlasv1\.[A-Za-z0-9_-]{60,}/g, service: "Terraform", name: "TF_TOKEN" },
  { re: /\bglsa_[A-Za-z0-9]{32}_[a-f0-9]{8}\b/g, service: "Grafana", name: "GRAFANA_TOKEN" },
  { re: /\bglc_[A-Za-z0-9+/=]{32,}/g, service: "Grafana", name: "GRAFANA_CLOUD_TOKEN" },
  { re: /\bNRAK-[A-Z0-9]{27}\b/g, service: "New Relic", name: "NEW_RELIC_API_KEY" },
  {
    re: /\blsv2_(?:pt|sk)_[a-f0-9]{32}_[a-f0-9]{10}\b/g,
    service: "LangSmith",
    name: "LANGSMITH_API_KEY",
  },
  { re: /\bpcsk_[A-Za-z0-9_]{40,}\b/g, service: "Pinecone", name: "PINECONE_API_KEY" },
  { re: /\btvly-(?:dev-|prod-)?[A-Za-z0-9]{28,}\b/g, service: "Tavily", name: "TAVILY_API_KEY" },
  { re: /\bfc-[a-f0-9]{32}\b/g, service: "Firecrawl", name: "FIRECRAWL_API_KEY" },
  { re: /\bCFPAT-[A-Za-z0-9_-]{40,}/g, service: "Contentful", name: "CONTENTFUL_MANAGEMENT_TOKEN" },
  { re: /\bAGE-SECRET-KEY-1[0-9A-Z]{58}\b/g, service: "Other", name: "AGE_SECRET_KEY" },
  { re: /\bsq0(?:atp|csp)-[A-Za-z0-9_-]{22,}/g, service: "Square", name: "SQUARE_ACCESS_TOKEN" },
  { re: /\bEAAA[A-Za-z0-9_-]{60}\b/g, service: "Square", name: "SQUARE_ACCESS_TOKEN" },
];

const PLACEHOLDER =
  /^(?:x+|\*+|\.+|<.*>|\{.*\}|\$.*|changeme|change_me|your[\w-]*|example[\w-]*|placeholder|test|dummy|null|none|undefined|true|false|redacted|\[hidden by rig\])$/i;

/** A value the person labelled as a key: long, with digits, and mixed case or hex/UUID-like. */
function looksLikeKey(v: string): boolean {
  if (v.length < 20 || v.length > 512) return false;
  if (PLACEHOLDER.test(v) || /^[A-Z][A-Z0-9_]+$/.test(v)) return false;
  if (/^https?:\/\//i.test(v) || v.startsWith("/") || v.startsWith("~")) return false;
  if (/\.(?:toml|json|ya?ml|env|txt|js|ts|md)$/i.test(v)) return false;
  if (!/\d/.test(v)) return false;
  const mixed = /[a-z]/.test(v) && /[A-Z]/.test(v);
  const hexish = /^[0-9a-f-]+$/i.test(v) && v.replace(/-/g, "").length >= 32;
  return mixed || hexish || /[_.+/=-]/.test(v);
}

/** The service a sentence names, nearest to `at` first. */
function serviceNear(text: string, from: number, to: number): Service | null {
  const slice = text.slice(Math.max(0, from), to);
  let best: { s: Service; at: number } | null = null;
  for (const s of SERVICES) {
    const re = new RegExp(s.words.source, "gi");
    for (const m of slice.matchAll(re)) {
      const at = m.index ?? 0;
      if (!best || at > best.at) best = { s, at };
    }
  }
  return best?.s ?? null;
}

function nameFor(s: Service, kindWord: string): string {
  const k = kindWord.toLowerCase();
  if (/dsn/.test(k) && s.dsn) return s.dsn;
  if (/pass/.test(k) && s.password) return s.password;
  if (/secret/.test(k) && s.secret) return s.secret;
  if (/key/.test(k) && !/token/.test(k) && s.key) return s.key;
  return s.token;
}

const NOT_SECRET_NAME =
  /(?:_URL|_URI|_HOST|_HOSTNAME|_PORT|_PATH|_FILE|_DIR|_ENABLED|_MODE|_TTL|_EXPIRY|_EXPIRES(?:_AT)?|_LENGTH|_TYPE|_NAME|_ALGORITHM|_SCOPE|_SCOPES|_PROVIDER)$/;

/** Every secret in `text`, in order, without overlaps. */
export function detectSecrets(text: string): FoundSecret[] {
  if (text.length < 16 || text.length > 200_000) return [];
  const found: FoundSecret[] = [];
  const taken = (start: number, end: number) => found.some((f) => start < f.end && end > f.start);
  const add = (f: FoundSecret) => {
    if (f.value.length < 8 || taken(f.start, f.end)) return;
    found.push(f);
  };

  // 1. Service account JSON (Google Cloud, Google Play): kept whole, it's one credential.
  if (text.includes("private_key") && text.includes("client_email")) {
    for (let i = text.indexOf("{"); i >= 0; i = text.indexOf("{", i + 1)) {
      const end = matchingBrace(text, i);
      if (end < 0) continue;
      const raw = text.slice(i, end + 1);
      let j: Record<string, unknown>;
      try {
        j = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof j.private_key !== "string" || typeof j.client_email !== "string") continue;
      const before = text.slice(Math.max(0, i - 200), i);
      const play = /\bplay\b/i.test(before) || /play|android/i.test(String(j.client_email));
      add({
        start: i,
        end: end + 1,
        value: raw,
        name: play ? "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON" : "GOOGLE_APPLICATION_CREDENTIALS_JSON",
        service: play ? "Google Play" : "Google Cloud",
        note: String(j.client_email),
      });
      i = end;
    }
  }

  // 2. NAME=value / NAME: value / export NAME=value, where NAME says it's a secret.
  // On a line of its own or inline ("deploy with CLOUDFLARE_API_TOKEN=… please").
  const line =
    /(?<=^|[\s;(])(?:export[ \t]+|set[ \t]+|\$env:)?["']?([A-Za-z][A-Za-z0-9_]{1,63})["']?[ \t]*(?:=|:)[ \t]*(["'`]?)([^\s"'`]+?)\2(?=[\s,;)]|$)/gm;
  for (const m of text.matchAll(line)) {
    const rawName = m[1] as string;
    // Unquoted, a full stop ends the sentence, not the key.
    const value = m[2] ? (m[3] as string) : (m[3] as string).replace(/[.,]+$/, "");
    const upper = rawName.toUpperCase();
    // Lowercase keys in prose ("note: …") aren't variables; JSON-ish camelCase isn't either.
    if (rawName !== upper) continue;
    const credsUrl = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i.test(value);
    const regionWithAws =
      /^AWS_(?:DEFAULT_)?REGION$/.test(upper) && /\bAWS_(?:ACCESS|SECRET)/.test(text);
    if (!credsUrl && !regionWithAws) {
      if (!SECRET_NAME.test(upper) && !/_DSN$/.test(upper)) continue;
      if (NOT_SECRET_NAME.test(upper)) continue;
      if (value.length < 8 || PLACEHOLDER.test(value)) continue;
      if (/^https?:\/\/[^@]*$/i.test(value) || /^\d+$/.test(value) || value.startsWith("/"))
        continue;
    }
    const start =
      (m.index ?? 0) +
      (m[0] as string).lastIndexOf(m[2] + (m[3] as string)) +
      (m[2] as string).length;
    const fmt = FORMATS.find((f) => new RegExp(`^(?:${f.re.source})$`).test(value));
    add({
      start,
      end: start + value.length,
      value,
      name: upper,
      service: fmt?.service ?? serviceFromName(upper),
    });
  }

  // 3. Well-known formats. A service named just before refines it ("clerk: sk_live_…").
  for (const f of FORMATS) {
    for (const m of text.matchAll(f.re)) {
      const start = m.index ?? 0;
      const value = m[0];
      let { name, service } = f;
      const said = serviceNear(text, start - 60, start);
      if (said && f.alt?.includes(said.service)) {
        service = said.service;
        name = said.token;
      }
      add({ start, end: start + value.length, value, name, service });
    }
  }

  // 4. AWS secret access keys: 40 characters, only beside an access key id or labelled.
  const awsIds = found.filter((f) => f.name === "AWS_ACCESS_KEY_ID");
  for (const m of text.matchAll(/(?<![A-Za-z0-9/+=])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=])/g)) {
    const start = m.index ?? 0;
    const v = m[0];
    if (!(/[a-z]/.test(v) && /[A-Z]/.test(v) && /\d/.test(v))) continue;
    const nearId = awsIds.some((f) => Math.abs(f.start - start) < 300);
    const labelled = /aws[^\n]{0,30}secret|secret[\s_-]?access[\s_-]?key/i.test(
      text.slice(Math.max(0, start - 60), start),
    );
    if (nearId || labelled)
      add({
        start,
        end: start + v.length,
        value: v,
        name: "AWS_SECRET_ACCESS_KEY",
        service: "AWS",
      });
  }

  // 5. A key right after the service's name and what it is: "my vercel token is …",
  //    "posthog key: …", "here's the cloudflare api token …".
  const VALUE = /[A-Za-z0-9_][A-Za-z0-9_\-.+/=:]{15,}/y;
  for (const s of SERVICES) {
    const re = new RegExp(s.words.source, "gi");
    for (const m of text.matchAll(re)) {
      const after = (m.index ?? 0) + m[0].length;
      // What it is, within a few words: "api token", "personal access token", "key".
      const rest = text.slice(after, after + 80);
      const kind =
        /^(?:['’]s)?(?:[ \t]+[\w-]+){0,3}?[ \t]+((?:api|access|auth|personal|deploy|bot|secret|service[ \t]role|app)?[ \t_-]?(?:api[ \t_-]?)?(?:key|token|secret|password|passwd|pat|dsn|credentials?))\b/i.exec(
          rest,
        );
      if (!kind) continue;
      let at = after + kind[0].length;
      const sep =
        /^[ \t]*(?:\b(?:is|was|=|here|it['’]?s|this|one|below)\b|[:=\-–—>]|[ \t])*[ \t\n]*[`"']?/i.exec(
          text.slice(at, at + 40),
        );
      at += sep ? sep[0].length : 0;
      VALUE.lastIndex = at;
      const v = VALUE.exec(text);
      if (!v) continue;
      const value = v[0].replace(/[.,;:)]+$/, "");
      if (!looksLikeKey(value)) continue;
      add({
        start: at,
        end: at + value.length,
        value,
        name: nameFor(s, kind[1] as string),
        service: s.service,
      });
    }
  }

  // 6. A private key on its own (not inside a service account's JSON).
  for (const m of text.matchAll(
    /-----BEGIN ([A-Z ]*)PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g,
  )) {
    const start = m.index ?? 0;
    const said = serviceNear(text, start - 80, start);
    add({
      start,
      end: start + m[0].length,
      value: m[0],
      name: said
        ? `${said.token.split("_")[0]}_PRIVATE_KEY`
        : /OPENSSH/.test(m[1] ?? "")
          ? "SSH_PRIVATE_KEY"
          : "PRIVATE_KEY",
      service: said?.service ?? "Other",
    });
  }

  return found.sort((a, b) => a.start - b.start);
}

function serviceFromName(name: string): string {
  for (const s of SERVICES) {
    const head = s.token.split("_")[0] as string;
    if (name.startsWith(`${head}_`) || name === head) return s.service;
  }
  if (/^(?:GCP|GCLOUD|GOOGLE)_/.test(name)) return "Google Cloud";
  if (/^(?:DD|DATADOG)_/.test(name)) return "Datadog";
  if (/^(?:CF|CLOUDFLARE)_/.test(name)) return "Cloudflare";
  return "Other";
}

/** Index of the `}` closing the `{` at `open`, skipping strings, or -1. */
function matchingBrace(text: string, open: number): number {
  let depth = 0;
  let inStr = false;
  for (let i = open; i < text.length && i < open + 20_000; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/** `text` with each found secret's value (everywhere it appears) replaced by `$NAME`. */
export function replaceSecrets(text: string, found: { value: string; name: string }[]): string {
  let out = text;
  for (const f of [...found].sort((a, b) => b.value.length - a.value.length))
    out = out.split(f.value).join(`$${f.name}`);
  return out;
}
