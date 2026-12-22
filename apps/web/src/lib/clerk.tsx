import { ClerkProvider, HandleSSOCallback, useUser } from "@clerk/react";
import { useSignIn as useLegacySignIn } from "@clerk/react/legacy";
import type { ReactNode } from "react";
import { useEffect } from "react";
import { toast } from "sonner";
import {
  clerkTicketFromUrl,
  getStoredClerkHandoff,
  readClerkHandoffFromHash,
} from "./clerk-handoff";
import { desktop } from "./desktop";
import { mobile } from "./native";

/** One-time tickets burn on use; React StrictMode remounts must not retry the same ticket. */
const clerkTicketsStarted = new Set<string>();

/** Desktop OAuth returns here from Safari/Chrome (Clerk native allowlist). */
export const CLERK_DESKTOP_SSO_CALLBACK = "rigcode://oauth-callback";

/** Production Account Portal return; jeetstack bounces to local Rig with a session handoff. */
export const CLERK_WEB_SSO_CALLBACK = "https://jeetstack.com/rig/clerk-return/";

/** Hosted Account Portal (production). Never start Google/GitHub from 127.0.0.1 — that yields authorization_invalid. */
export const CLERK_ACCOUNT_SIGN_IN_URL = "https://accounts.jeetstack.com/sign-in";

/**
 * Open production Account Portal sign-in (Google/GitHub/passkeys).
 * Desktop sets `to=app` so the bounce returns through `rigcode://` into the packaged app.
 */
export function clerkWebHostedSignInUrl(opts?: { toApp?: boolean }) {
  const returnTo = new URL(CLERK_WEB_SSO_CALLBACK);
  if (opts?.toApp) returnTo.searchParams.set("to", "app");
  const u = new URL(CLERK_ACCOUNT_SIGN_IN_URL);
  u.searchParams.set("redirect_url", returnTo.toString());
  return u.toString();
}

/** Publishable key from Vite env. Empty → Account UI shows setup instructions. */
export const CLERK_PUBLISHABLE_KEY =
  (import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined)?.trim() ?? "";

export function clerkEnabled() {
  // The phone app signs in natively (Google blocks OAuth inside web views); see lib/native.ts.
  if (mobile) return false;
  return CLERK_PUBLISHABLE_KEY.startsWith("pk_");
}

/** True when Clerk redirected back after Google/GitHub OAuth. */
export function isClerkSsoCallback() {
  if (typeof window === "undefined") return false;
  const q = new URLSearchParams(window.location.search);
  return (
    q.has("sso") ||
    q.has("__clerk_status") ||
    q.has("__clerk_created_session") ||
    q.has("__clerk_handshake")
  );
}

/** Origin for SSO redirect URLs (must match Clerk allowlist exactly). */
export function clerkSsoOrigin() {
  if (typeof window === "undefined") return "";
  return window.location.origin.replace(/\/$/, "");
}

/** OAuth return URL. Desktop uses a custom scheme so Google/GitHub can run in the system browser. */
export function clerkSsoReturnUrl() {
  if (typeof window === "undefined") return "";
  if (desktop) return CLERK_DESKTOP_SSO_CALLBACK;
  const origin = clerkSsoOrigin();
  return origin ? `${origin}/` : "/";
}

function clerkSsoFailureHint(status: string, code: string | null) {
  if (status === "expired") {
    return "That sign-in link expired. Start Google or GitHub again from Rig.";
  }
  if (desktop) {
    return "Finish Google or GitHub in Safari or Chrome (passkeys and saved passwords work there), then wait for Rig to come back to the front.";
  }
  if (status === "client_mismatch" || code === "client_mismatch") {
    return "This sign-in started in a different tab. Close extra tabs and try again.";
  }
  return "Sign-in did not finish. Retry Google or GitHub from this page.";
}

function clerkAllowedRedirectOrigins(): string[] {
  const origins = [
    "http://127.0.0.1:4580",
    "http://localhost:4580",
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    CLERK_DESKTOP_SSO_CALLBACK,
    CLERK_WEB_SSO_CALLBACK,
  ];
  const current = clerkSsoOrigin();
  if (current && !origins.includes(current)) origins.push(current);
  return origins;
}

function ClerkHandoffListener({ children }: { children: ReactNode }) {
  useEffect(() => {
    readClerkHandoffFromHash();
    const onHash = () => {
      readClerkHandoffFromHash();
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return children;
}

export function RigClerkProvider({ children }: { children: ReactNode }) {
  if (!clerkEnabled()) return children;
  // Capture hash handoff as early as possible (before React children mount).
  if (typeof window !== "undefined") readClerkHandoffFromHash();
  return (
    <ClerkProvider
      publishableKey={CLERK_PUBLISHABLE_KEY}
      // Desktop: don't navigate away on sign-out — a remount can leave Account on the Clerk Retry
      // screen. Web still returns home after a hosted session ends.
      afterSignOutUrl={desktop ? undefined : "/"}
      signInFallbackRedirectUrl="/"
      signUpFallbackRedirectUrl="/"
      standardBrowser={!desktop}
      allowedRedirectOrigins={clerkAllowedRedirectOrigins()}
      allowedRedirectProtocols={["http", "https", "rigcode"]}
    >
      <ClerkHandoffListener>
        <ClerkAuthGates>{children}</ClerkAuthGates>
      </ClerkHandoffListener>
    </ClerkProvider>
  );
}

function ClerkAuthGates({ children }: { children: ReactNode }) {
  const ticket = clerkTicketFromUrl() || getStoredClerkHandoff()?.ticket || null;
  if (ticket) return <TicketHandoff ticket={ticket}>{children}</TicketHandoff>;
  if (isClerkSsoCallback()) return <SsoCallbackGate>{children}</SsoCallbackGate>;
  return children;
}

/** Best-effort: adopt ticket into Clerk client. Account UI also works from handoff JWT alone. */
function TicketHandoff({ ticket, children }: { ticket: string; children: ReactNode }) {
  const { isLoaded, isSignedIn } = useUser();
  const { isLoaded: signInLoaded, signIn, setActive } = useLegacySignIn();

  useEffect(() => {
    if (!isLoaded || !signInLoaded) return;
    if (isSignedIn) {
      window.history.replaceState(null, "", "/");
      return;
    }
    if (!signIn || !setActive || !ticket) return;
    if (clerkTicketsStarted.has(ticket)) return;
    clerkTicketsStarted.add(ticket);

    void (async () => {
      try {
        const attempt = await signIn.create({ strategy: "ticket", ticket });
        if (attempt.status === "complete" && attempt.createdSessionId) {
          await setActive({ session: attempt.createdSessionId });
        }
      } catch {
        // Handoff JWT still powers Account on localhost when Clerk cookies can't stick.
      } finally {
        window.history.replaceState(null, "", "/");
      }
    })();
  }, [isLoaded, isSignedIn, signInLoaded, signIn, setActive, ticket]);

  return children;
}

function SsoCallbackGate({ children }: { children: ReactNode }) {
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const status = q.get("__clerk_status");
    if (status !== "failed" && status !== "client_mismatch" && status !== "expired") return;
    const code = q.get("__clerk_error_code");
    toast.error("Google or GitHub sign-in did not finish", {
      description: clerkSsoFailureHint(status, code),
      duration: 14_000,
    });
    window.history.replaceState(null, "", "/");
  }, []);

  const goHome = () => {
    window.location.replace("/");
  };
  return (
    <>
      <HandleSSOCallback
        navigateToApp={() => goHome()}
        navigateToSignIn={() => goHome()}
        navigateToSignUp={() => goHome()}
      />
      {children}
    </>
  );
}
