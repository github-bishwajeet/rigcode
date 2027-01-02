import type { AppId, IntegrationId } from "@rigcode/contracts";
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

/**
 * One-color logos drawn in the brand's color (the dark ones get a lighter shade in dark mode so
 * they stay visible). GitHub's and Notion's are black and white, so they follow the text color.
 */
const LOGO_COLOR: Partial<Record<AppId, string>> = {
  gitlab: "text-[#fc6d26]",
  bitbucket: "text-[#2684ff]",
  linear: "text-[#5e6ad2]",
  jira: "text-[#1868db] dark:text-[#4c9aff]",
  sentry: "text-[#362d59] dark:text-[#a78bfa]",
  github: "text-foreground",
};

/** The full-color logos, for apps whose logo has more than one color. */
function ColorLogo({ id, className }: { id: AppId; className?: string }) {
  switch (id) {
    case "slack":
      return (
        <svg viewBox="0 0 54 54" className={className} aria-hidden>
          <path
            fill="#36c5f0"
            d="M19.712.133a5.381 5.381 0 0 0-5.376 5.387 5.381 5.381 0 0 0 5.376 5.386h5.376V5.52A5.381 5.381 0 0 0 19.712.133m0 14.365H5.376A5.381 5.381 0 0 0 0 19.884a5.381 5.381 0 0 0 5.376 5.387h14.336a5.381 5.381 0 0 0 5.376-5.387 5.381 5.381 0 0 0-5.376-5.386"
          />
          <path
            fill="#2eb67d"
            d="M53.76 19.884a5.381 5.381 0 0 0-5.376-5.386 5.381 5.381 0 0 0-5.376 5.386v5.387h5.376a5.381 5.381 0 0 0 5.376-5.387m-14.336 0V5.52A5.381 5.381 0 0 0 34.048.133a5.381 5.381 0 0 0-5.376 5.387v14.364a5.381 5.381 0 0 0 5.376 5.387 5.381 5.381 0 0 0 5.376-5.387"
          />
          <path
            fill="#ecb22e"
            d="M34.048 54a5.381 5.381 0 0 0 5.376-5.387 5.381 5.381 0 0 0-5.376-5.386h-5.376v5.386A5.381 5.381 0 0 0 34.048 54m0-14.365h14.336a5.381 5.381 0 0 0 5.376-5.386 5.381 5.381 0 0 0-5.376-5.387H34.048a5.381 5.381 0 0 0-5.376 5.387 5.381 5.381 0 0 0 5.376 5.386"
          />
          <path
            fill="#e01e5a"
            d="M0 34.249a5.381 5.381 0 0 0 5.376 5.386 5.381 5.381 0 0 0 5.376-5.386v-5.387H5.376A5.381 5.381 0 0 0 0 34.25m14.336-.001v14.364A5.381 5.381 0 0 0 19.712 54a5.381 5.381 0 0 0 5.376-5.387V34.25a5.381 5.381 0 0 0-5.376-5.387 5.381 5.381 0 0 0-5.376 5.387"
          />
        </svg>
      );
    case "figma":
      return (
        <svg viewBox="0 0 38 57" className={className} aria-hidden>
          <path fill="#1abcfe" d="M19 28.5a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0z" />
          <path fill="#0acf83" d="M0 47.5A9.5 9.5 0 0 1 9.5 38H19v9.5a9.5 9.5 0 1 1-19 0z" />
          <path fill="#ff7262" d="M19 0v19h9.5a9.5 9.5 0 1 0 0-19H19z" />
          <path fill="#f24e1e" d="M0 9.5A9.5 9.5 0 0 0 9.5 19H19V0H9.5A9.5 9.5 0 0 0 0 9.5z" />
          <path fill="#a259ff" d="M0 28.5A9.5 9.5 0 0 0 9.5 38H19V19H9.5A9.5 9.5 0 0 0 0 28.5z" />
        </svg>
      );
    case "google-drive":
      return (
        <svg viewBox="0 0 87.3 78" className={className} aria-hidden>
          <path
            fill="#0066da"
            d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z"
          />
          <path
            fill="#00ac47"
            d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0-1.2 4.5h27.5z"
          />
          <path
            fill="#ea4335"
            d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z"
          />
          <path
            fill="#00832d"
            d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z"
          />
          <path
            fill="#2684fc"
            d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z"
          />
          <path
            fill="#ffba00"
            d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z"
          />
        </svg>
      );
    case "google-calendar":
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden>
          <path fill="#fff" d="M5.5 5.5h13v13h-13z" />
          <path fill="#4285f4" d="M2.5 0h16v5.5h-13v13H0V2.5A2.5 2.5 0 0 1 2.5 0z" />
          <path fill="#1967d2" d="M0 18.5h5.5V24H2.5A2.5 2.5 0 0 1 0 21.5z" />
          <path fill="#34a853" d="M5.5 18.5h13V24h-13z" />
          <path fill="#fbbc04" d="M18.5 0h3A2.5 2.5 0 0 1 24 2.5v16h-5.5z" />
          <path fill="#ea4335" d="M18.5 18.5H24L18.5 24z" />
          <path
            fill="#4285f4"
            d="M8.2 15.9c-.5-.35-.85-.85-1-1.5l.95-.4c.1.4.3.7.55.9.25.2.55.3.9.3.35 0 .66-.1.9-.32.25-.22.38-.5.38-.83 0-.34-.13-.62-.4-.84-.26-.21-.6-.32-.99-.32h-.55v-.94h.5c.33 0 .6-.09.83-.27.22-.18.33-.42.33-.73 0-.27-.1-.49-.3-.65-.2-.17-.45-.25-.75-.25-.3 0-.53.08-.7.24-.18.16-.3.36-.38.6l-.94-.4c.13-.36.36-.67.7-.95.34-.27.78-.41 1.32-.41.4 0 .76.08 1.08.23.32.16.57.37.75.64.18.28.27.58.27.93 0 .35-.08.65-.25.9-.17.24-.38.43-.62.56v.06c.32.13.58.34.78.61.2.28.3.6.3.98 0 .38-.1.72-.29 1.01-.19.3-.45.53-.79.7-.33.17-.71.26-1.13.26-.49 0-.94-.14-1.35-.42zm5.9-4.75-1.04.75-.52-.79 1.86-1.34h.72v6.31h-1.02z"
          />
        </svg>
      );
    case "posthog":
      // Three columns of slanted tiles (blue, yellow, orange) and the hedgehog.
      return (
        <svg viewBox="1 -4 28 26" className={className} aria-hidden>
          <path
            fill="#1d4aff"
            d="M2 17.5 6.5 13v4.5H2Zm0-6.3 4.5-4.5v4.5L2 15.7v-4.5Zm0-6.3L6.5.4v4.5L2 9.4V4.9Z"
          />
          <path fill="#f9bd2b" d="M8.3 17.5 12.8 13v4.5H8.3Zm0-6.3 4.5-4.5v4.5l-4.5 4.5v-4.5Z" />
          <path fill="#f54e00" d="M14.6 17.5 19.1 13v4.5h-4.5Z" />
          <path className="fill-foreground" d="M20.9 17.5V7.4l6.9 6.9c1 1 .3 3.2-1.1 3.2Z" />
          <circle cx="24.2" cy="13.6" r="1" className="fill-background" />
        </svg>
      );
    case "notion":
      return (
        <svg viewBox="0 0 24 24" className={className} aria-hidden>
          <rect
            x="3"
            y="2.5"
            width="18"
            height="19"
            rx="2.5"
            fill="#fff"
            stroke="#000"
            strokeWidth="1.8"
          />
          <path
            d="M8.5 16.5v-9l7 9v-9"
            fill="none"
            stroke="#000"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    default:
      return null;
  }
}

/** The app's logo in its own colors: the full-color one, or its mark in the brand color. */
export function AppLogo({ id, className }: { id: AppId | IntegrationId; className?: string }) {
  // Teams is an integration but not an app yet; it keeps its one-color mark.
  if (id === "teams") return <IntegrationMark id={id} className={className} />;
  return (
    ColorLogo({ id, className: cn("size-4", className) }) ?? (
      <AppMark id={id} className={cn("size-4", className, LOGO_COLOR[id])} />
    )
  );
}

/** The app's logo in its own colors, on a plain rounded tile. */
export function AppIcon({ id, className }: { id: AppId; className?: string }) {
  const color = ColorLogo({ id, className: "size-[58%]" });
  return (
    <span
      className={cn(
        "flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background shadow-sm",
        className,
      )}
    >
      {color ?? <AppMark id={id} className={cn("size-[58%]", LOGO_COLOR[id])} />}
    </span>
  );
}
