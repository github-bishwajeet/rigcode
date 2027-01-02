import type { AppId } from "@rigcode/contracts";
import { cn } from "@/lib/utils";
import { IntegrationMark } from "../ThreadIntegrations";

/** Each app's mark, one color (currentColor) like the rest of the rail. */
export function AppMark({ id, className }: { id: AppId; className?: string }) {
  const cls = cn("size-4", className);
  switch (id) {
    case "github":
    case "gitlab":
    case "bitbucket":
    case "linear":
    case "jira":
    case "slack":
      return <IntegrationMark id={id} className={className} />;
    case "sentry":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="none" stroke="currentColor">
          <path
            d="M3 19.5h3.2a7.6 7.6 0 0 0-3.1-6.1M13.9 19.5h3.6A14 14 0 0 0 8.6 6.9M12 3.6a1.6 1.6 0 0 1 2.8 0l6.9 12.7a1.6 1.6 0 0 1-1.4 2.4h-2.8"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M12 3.6 3.1 18.9" strokeWidth="2.2" strokeLinecap="round" />
        </svg>
      );
    case "posthog":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M2 17.5 6.5 13v4.5H2Zm0-6.3 4.5-4.5v4.5L2 15.7v-4.5Zm0-6.3L6.5.4v4.5L2 9.4V4.9Zm6.3 6.3L12.8 6.7v4.5l-4.5 4.5v-4.5Zm0 6.3 4.5-4.5V17.5H8.3Zm6.3-6.3 4.5 4.5c.7.7.2 1.8-.7 1.8H14.6v-6.3Z" />
        </svg>
      );
    case "figma":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M8.5 2h3.25v6.5H8.5a3.25 3.25 0 0 1 0-6.5Zm4.75 0h2.25a3.25 3.25 0 0 1 0 6.5h-2.25V2ZM8.5 10h3.25v6.5H8.5a3.25 3.25 0 0 1 0-6.5Zm6.75 0a3.25 3.25 0 1 1 0 6.5 3.25 3.25 0 0 1 0-6.5ZM8.5 18h3.25v.75A3.25 3.25 0 1 1 8.5 18Z" />
        </svg>
      );
    case "notion":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="none" stroke="currentColor">
          <rect x="3.5" y="3" width="17" height="18" rx="2.5" strokeWidth="1.8" />
          <path
            d="M8.5 16.5v-9l7 9v-9"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "google-drive":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="currentColor">
          <path d="M8.3 3h7.4l6.1 10.6h-7.4L8.3 3Zm-1.7 1 3.7 6.4-6.1 10.6L.5 14.6 6.6 4Zm2.5 11.6h12.7l-3.7 6.4H5.4l3.7-6.4Z" />
        </svg>
      );
    case "google-calendar":
      return (
        <svg viewBox="0 0 24 24" className={cls} aria-hidden fill="none" stroke="currentColor">
          <rect x="3" y="4.5" width="18" height="16.5" rx="3" strokeWidth="1.8" />
          <path d="M3 9.5h18M8 2.5v4M16 2.5v4" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M8.5 13.5h2v4M13.5 13.5h2.5l-1.5 4" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      );
  }
}

/** Each app's brand color, behind its mark in the App Store. */
const APP_COLOR: Record<AppId, string> = {
  github: "#24292f",
  gitlab: "#fc6d26",
  bitbucket: "#0052cc",
  linear: "#5e6ad2",
  jira: "#1868db",
  slack: "#4a154b",
  sentry: "#362d59",
  posthog: "#f54e00",
  figma: "#f24e1e",
  notion: "#191919",
  "google-drive": "#1fa463",
  "google-calendar": "#4285f4",
};

/** The app's mark in white on a rounded square of its brand color. */
export function AppIcon({ id, className }: { id: AppId; className?: string }) {
  return (
    <span
      className={cn(
        "flex size-11 shrink-0 items-center justify-center rounded-xl text-white shadow-sm ring-1 ring-black/5 ring-inset dark:ring-white/15",
        className,
      )}
      style={{ backgroundColor: APP_COLOR[id] }}
    >
      <AppMark id={id} className="size-[55%]" />
    </span>
  );
}
