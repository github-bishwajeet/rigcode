import type { SecretRef } from "@rigcode/contracts";
import { toast } from "sonner";
import { set } from "../store";

/**
 * Settings → Secrets, opened from elsewhere (a key chip in a message, the "Saved" toast). The
 * Settings tab is picked the way SettingsPanel restores it: its saved tab, or its tab event when
 * Settings is already open.
 */
let focus: string | null = null;
export const SECRET_FOCUS_EVENT = "rig:secret-focus";

/** The entry to scroll to once the Secrets tab shows, once. */
export function takeSecretFocus(): string | null {
  const f = focus;
  focus = null;
  return f;
}

export function openSecret(id?: string) {
  focus = id ?? null;
  try {
    localStorage.setItem("rig.settings.tab", "secrets");
  } catch {}
  set({ view: "settings" });
  window.dispatchEvent(new CustomEvent("rig:settings-tab", { detail: "secrets" }));
  window.dispatchEvent(new CustomEvent(SECRET_FOCUS_EVENT, { detail: id ?? null }));
}

const listeners = new Set<() => void>();

/** Called when the vault changed on the computer (values never come with it). */
export function onSecretsChanged(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function secretsChanged() {
  for (const fn of listeners) fn();
}

/** "Saved CLOUDFLARE_API_TOKEN to Secrets", with a way there. */
export function toastSaved(refs: SecretRef[]) {
  if (!refs.length) return;
  toast(`Saved ${refs.map((r) => r.name).join(", ")} to Secrets`, {
    description: "Agents use it by name. The key isn't in the thread.",
    action: { label: "Open", onClick: () => openSecret(refs[0]?.id) },
  });
}

/** Services in the picker, with the name each one's secret usually goes by. */
export const SECRET_SERVICES: { service: string; name: string }[] = [
  { service: "Cloudflare", name: "CLOUDFLARE_API_TOKEN" },
  { service: "AWS", name: "AWS_SECRET_ACCESS_KEY" },
  { service: "Google Cloud", name: "GOOGLE_APPLICATION_CREDENTIALS_JSON" },
  { service: "Google Play", name: "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON" },
  { service: "Firebase", name: "FIREBASE_TOKEN" },
  { service: "PostHog", name: "POSTHOG_API_KEY" },
  { service: "Sentry", name: "SENTRY_AUTH_TOKEN" },
  { service: "GitHub", name: "GITHUB_TOKEN" },
  { service: "GitLab", name: "GITLAB_TOKEN" },
  { service: "OpenAI", name: "OPENAI_API_KEY" },
  { service: "Anthropic", name: "ANTHROPIC_API_KEY" },
  { service: "Stripe", name: "STRIPE_SECRET_KEY" },
  { service: "Slack", name: "SLACK_BOT_TOKEN" },
  { service: "Vercel", name: "VERCEL_TOKEN" },
  { service: "Netlify", name: "NETLIFY_AUTH_TOKEN" },
  { service: "Fly.io", name: "FLY_API_TOKEN" },
  { service: "Railway", name: "RAILWAY_TOKEN" },
  { service: "Supabase", name: "SUPABASE_ACCESS_TOKEN" },
  { service: "Expo", name: "EXPO_TOKEN" },
  { service: "npm", name: "NPM_TOKEN" },
  { service: "Datadog", name: "DD_API_KEY" },
  { service: "Resend", name: "RESEND_API_KEY" },
  { service: "Twilio", name: "TWILIO_AUTH_TOKEN" },
  { service: "Hugging Face", name: "HF_TOKEN" },
  { service: "Other", name: "" },
];
