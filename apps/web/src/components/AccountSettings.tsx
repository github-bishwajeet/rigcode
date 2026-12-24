import { useAuth, useClerk, useUser } from "@clerk/react";
import type { AccountDevice, AccountSessionsResult, AccountStatus } from "@rigcode/contracts";
import { KeyRound, LogOut, MonitorSmartphone, Trash2, UserRound } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { clerkEnabled, clerkWebHostedSignInUrl } from "../lib/clerk";
import {
  type ClerkHandoffUser,
  clearStoredClerkHandoff,
  getStoredClerkHandoff,
  markSignInStarted,
  subscribeClerkHandoff,
} from "../lib/clerk-handoff";
import { request } from "../lib/connection";
import { desktop } from "../lib/desktop";
import { Img } from "./Img";

type Busy =
  | "google"
  | "github"
  | "out"
  | "profile"
  | "password"
  | "delete"
  | `revoke:${string}`
  | null;

function GoogleMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <path
        fill="#4285F4"
        d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
      />
      <path
        fill="#34A853"
        d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
      />
      <path
        fill="#FBBC05"
        d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"
      />
      <path
        fill="#EA4335"
        d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"
      />
    </svg>
  );
}

function GitHubMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden fill="currentColor">
      <path d="M12 2C6.477 2 2 6.586 2 12.253c0 4.527 2.865 8.367 6.839 9.72.5.094.682-.222.682-.482 0-.237-.009-.866-.014-1.7-2.782.618-3.369-1.37-3.369-1.37-.455-1.18-1.11-1.494-1.11-1.494-.908-.636.069-.623.069-.623 1.004.072 1.532 1.055 1.532 1.055.892 1.566 2.341 1.114 2.91.852.091-.662.35-1.114.636-1.37-2.22-.259-4.555-1.14-4.555-5.077 0-1.122.39-2.04 1.03-2.759-.103-.26-.447-1.302.098-2.714 0 0 .84-.275 2.75 1.053A9.35 9.35 0 0 1 12 6.844c.85.004 1.705.117 2.504.344 1.909-1.328 2.747-1.053 2.747-1.053.546 1.412.202 2.454.1 2.714.64.72 1.028 1.637 1.028 2.759 0 3.948-2.34 4.815-4.566 5.068.359.317.679.943.679 1.901 0 1.372-.012 2.477-.012 2.814 0 .263.18.58.688.481A10.01 10.01 0 0 0 22 12.253C22 6.586 17.523 2 12 2z" />
    </svg>
  );
}

function ClerkMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={className} aria-hidden>
      <path
        fill="currentColor"
        d="M22.08 7.2c-1.44-1.12-3.28-1.76-5.2-1.76-4.8 0-8.72 3.92-8.72 8.72s3.92 8.72 8.72 8.72c1.92 0 3.76-.64 5.2-1.76l2.56 2.56A11.9 11.9 0 0 1 16.88 26C10.16 26 4.72 20.56 4.72 13.84S10.16 1.68 16.88 1.68c2.64 0 5.12.88 7.12 2.4l-1.92 3.12z"
      />
      <path
        fill="currentColor"
        d="M27.28 13.84h-4.48c0-2.48-2.08-4.48-4.64-4.48v-4.48c4.96 0 9.12 4 9.12 8.96z"
        opacity=".55"
      />
    </svg>
  );
}

function Row(props: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-6 px-4 py-3">
      <div className="min-w-0">
        <div className="text-[13px] font-medium">{props.label}</div>
        {props.hint && <div className="mt-0.5 text-xs text-muted-foreground">{props.hint}</div>}
      </div>
      <div className="shrink-0">{props.children}</div>
    </div>
  );
}

function SecuredByClerk() {
  return (
    <a
      href="https://clerk.com"
      target="_blank"
      rel="noreferrer"
      className="flex items-center justify-center gap-1.5 px-4 py-2.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
    >
      <ClerkMark className="size-3.5" />
      Secured by Clerk
    </a>
  );
}

function formatWhen(value: number) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function deviceLabel(s: AccountDevice) {
  const browser = [s.browserName, s.browserVersion].filter(Boolean).join(" ");
  const device = s.deviceType || (s.isMobile ? "Mobile" : "Desktop");
  if (browser && device) return `${browser} · ${device}`;
  return browser || device || "Signed-in device";
}

function devicePlace(s: AccountDevice) {
  const place = [s.city, s.country].filter(Boolean).join(", ");
  if (place && s.ipAddress) return `${place} · ${s.ipAddress}`;
  return place || s.ipAddress || null;
}

/** Settings → Account: Google / GitHub via Clerk; links identity for same-account mobile. */
export function AccountSettings() {
  if (!clerkEnabled()) {
    return (
      <>
        <Row
          label="Sign in"
          hint="Add VITE_CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY (see .env.example), enable Google + GitHub in the Clerk dashboard, then restart Rig."
        >
          <span className="text-xs text-muted-foreground">Not configured</span>
        </Row>
        <SecuredByClerk />
      </>
    );
  }
  return <AccountSettingsLive />;
}

function AccountSettingsLive() {
  const { isLoaded, isSignedIn, user } = useUser();
  const { signOut } = useClerk();
  const { getToken } = useAuth();
  const [handoffUser, setHandoffUser] = useState<ClerkHandoffUser | null>(
    () => getStoredClerkHandoff()?.user ?? null,
  );
  const [status, setStatus] = useState<AccountStatus | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [sessions, setSessions] = useState<AccountDevice[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [passwordEnabled, setPasswordEnabled] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [savedFirstName, setSavedFirstName] = useState("");
  const [savedLastName, setSavedLastName] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState("");

  const authedUser = user
    ? {
        id: user.id,
        email:
          user.primaryEmailAddress?.emailAddress ?? user.emailAddresses[0]?.emailAddress ?? null,
        name: user.fullName ?? user.username ?? null,
        imageUrl: user.imageUrl ?? null,
        provider: user.externalAccounts[0]?.provider ?? null,
        firstName: user.firstName ?? null,
        lastName: user.lastName ?? null,
      }
    : handoffUser
      ? {
          id: handoffUser.id,
          email: handoffUser.email,
          name: handoffUser.name,
          imageUrl: handoffUser.imageUrl,
          provider: handoffUser.provider,
          firstName: handoffUser.firstName,
          lastName: handoffUser.lastName,
        }
      : null;
  const hasAccount = Boolean(isSignedIn && user) || Boolean(handoffUser);

  /** Best-effort Clerk JWT; desktop handoff tokens expire fast — server can use the linked account. */
  const clerkJwtIfAny = useCallback(async () => {
    try {
      const live = await getToken({ skipCache: true });
      if (live) return live;
    } catch {
      // Native / handoff sessions often have no Clerk client token.
    }
    return getStoredClerkHandoff()?.jwt || undefined;
  }, [getToken]);

  const refresh = useCallback(async () => {
    try {
      setStatus(await request<AccountStatus>({ type: "account.status" }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't load account");
    }
  }, []);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      const result = await request<AccountSessionsResult>({
        type: "account.sessions",
        clerkJwt: await clerkJwtIfAny(),
      });
      setSessions(result.sessions);
      setPasswordEnabled(result.passwordEnabled);
      setFirstName(result.firstName ?? "");
      setLastName(result.lastName ?? "");
      setSavedFirstName(result.firstName ?? "");
      setSavedLastName(result.lastName ?? "");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't load devices");
    } finally {
      setSessionsLoading(false);
    }
  }, [clerkJwtIfAny]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    return subscribeClerkHandoff((handoff) => {
      setHandoffUser(handoff?.user ?? null);
    });
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: link once per signed-in user id, not on every identity object
  useEffect(() => {
    if (!isLoaded) return;
    const identity = authedUser;
    if (!identity) return;
    let cancelled = false;
    void (async () => {
      try {
        const clerkJwt = await clerkJwtIfAny();
        if (!clerkJwt) return; // nothing the server could verify; sign in again
        const linked = await request<AccountStatus>({
          type: "account.link",
          clerkJwt,
          email: identity.email,
          name: identity.name,
          imageUrl: identity.imageUrl,
          provider: identity.provider,
        });
        await getToken({ skipCache: true }).catch(() => null);
        if (cancelled) return;
        setStatus(linked);
        if (linked.restartRequired) {
          toast.message("Restart Rig", {
            description: "So your phone can find this computer on Wi‑Fi.",
          });
        }
        await loadSessions();
      } catch (err) {
        if (!cancelled)
          toast.error(
            err instanceof Error ? err.message : "Couldn't link account on this computer",
          );
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isLoaded, authedUser?.id, getToken, loadSessions, clerkJwtIfAny]);

  const oauth = async (_strategy: "oauth_google" | "oauth_github") => {
    setBusy(_strategy === "oauth_google" ? "google" : "github");
    try {
      // Live Clerk: never start OAuth from the Electron/native client or 127.0.0.1 —
      // that yields authorization_invalid on /v1/oauth_callback. Use Account Portal;
      // desktop returns via rigcode:// after jeetstack mints a handoff.
      markSignInStarted();
      const url = clerkWebHostedSignInUrl({ toApp: Boolean(desktop) });
      if (desktop?.openExternal) {
        const ok = await desktop.openExternal(url);
        if (!ok) window.location.assign(url);
      } else {
        window.location.assign(url);
      }
      if (desktop) {
        toast("Finish in your browser", {
          description:
            "Saved passwords and passkeys work in Safari or Chrome. Rig signs you in when you come back.",
        });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Sign-in failed");
    } finally {
      setBusy(null);
    }
  };

  const unlink = async () => {
    setBusy("out");
    try {
      await request({ type: "account.unlink" });
      clearStoredClerkHandoff();
      setHandoffUser(null);
      setSessions([]);
      // Stay in the app — ClerkProvider omits afterSignOutUrl on desktop so this doesn't remount.
      await signOut().catch(() => null);
      await refresh();
      toast("Signed out of Rig account");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't sign out");
    } finally {
      setBusy(null);
    }
  };

  const saveProfile = async () => {
    setBusy("profile");
    try {
      const updated = await request<{
        firstName: string | null;
        lastName: string | null;
        name: string | null;
      }>({
        type: "account.updateProfile",
        clerkJwt: await clerkJwtIfAny(),
        firstName: firstName.trim(),
        lastName: lastName.trim(),
      });
      setSavedFirstName(updated.firstName ?? "");
      setSavedLastName(updated.lastName ?? "");
      setFirstName(updated.firstName ?? "");
      setLastName(updated.lastName ?? "");
      await refresh();
      toast("Profile updated");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't update profile");
    } finally {
      setBusy(null);
    }
  };

  const savePassword = async () => {
    if (newPassword.length < 8) {
      toast.error("Password must be at least 8 characters");
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error("Passwords don’t match");
      return;
    }
    setBusy("password");
    try {
      await request({
        type: "account.setPassword",
        clerkJwt: await clerkJwtIfAny(),
        password: newPassword,
        signOutOfOtherSessions: false,
      });
      setPasswordEnabled(true);
      setNewPassword("");
      setConfirmPassword("");
      toast(passwordEnabled ? "Password updated" : "Password added");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't save password");
    } finally {
      setBusy(null);
    }
  };

  const revoke = async (s: AccountDevice) => {
    setBusy(`revoke:${s.id}`);
    try {
      const result = await request<AccountSessionsResult>({
        type: "account.revokeSession",
        clerkJwt: await clerkJwtIfAny(),
        sessionId: s.id,
      });
      setSessions(result.sessions);
      toast("Device signed out");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't revoke device");
    } finally {
      setBusy(null);
    }
  };

  const deleteAccount = async () => {
    if (deleteConfirm.trim().toLowerCase() !== "delete") {
      toast.error('Type "delete" to confirm');
      return;
    }
    setBusy("delete");
    try {
      await request({ type: "account.delete", clerkJwt: await clerkJwtIfAny() });
      clearStoredClerkHandoff();
      setHandoffUser(null);
      setSessions([]);
      await signOut().catch(() => null);
      setDeleteOpen(false);
      await refresh();
      toast("Account deleted");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Couldn't delete account");
    } finally {
      setBusy(null);
    }
  };

  // Never block Account on Clerk SDK bootstrap — desktop auth is the hosted portal + handoff.
  // Show signed-in UI from Clerk user or stored handoff; otherwise show Google/GitHub immediately.
  if (hasAccount && authedUser) {
    const email = authedUser.email ?? status?.account?.email;
    const name =
      [firstName, lastName].filter(Boolean).join(" ").trim() ||
      authedUser.name ||
      email ||
      "Signed in";
    const profileDirty =
      firstName.trim() !== savedFirstName.trim() || lastName.trim() !== savedLastName.trim();

    return (
      <>
        <div className="flex items-start justify-between gap-6 px-4 py-3">
          <div className="flex min-w-0 items-start gap-3">
            {authedUser.imageUrl ? (
              <Img src={authedUser.imageUrl} alt="" className="size-8 shrink-0 rounded-full" />
            ) : (
              <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted">
                <UserRound className="size-4 text-muted-foreground" />
              </div>
            )}
            <div className="min-w-0">
              <div className="truncate text-[13px] font-medium">{name}</div>
              <div className="mt-0.5 text-xs text-muted-foreground">
                {email && name !== email ? `${email}. ` : ""}
                Sign in on your phone with the same account to connect on Wi‑Fi.
              </div>
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            disabled={busy === "out"}
            onClick={() => void unlink()}
          >
            {busy === "out" ? <Spinner /> : <LogOut />}
            Sign out
          </Button>
        </div>

        <div className="space-y-3 px-4 py-3">
          <div className="text-[13px] font-medium">Profile</div>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="space-y-1">
              <span className="text-[11px] text-muted-foreground">First name</span>
              <Input
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                autoComplete="given-name"
                disabled={busy === "profile"}
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-muted-foreground">Last name</span>
              <Input
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                autoComplete="family-name"
                disabled={busy === "profile"}
              />
            </label>
          </div>
          <div className="flex justify-end">
            <Button
              size="sm"
              disabled={busy === "profile" || !profileDirty}
              onClick={() => void saveProfile()}
            >
              {busy === "profile" ? <Spinner /> : null}
              Save profile
            </Button>
          </div>
        </div>

        <div className="space-y-3 px-4 py-3">
          <div className="flex items-center gap-2 text-[13px] font-medium">
            <KeyRound className="size-3.5 text-muted-foreground" />
            {passwordEnabled ? "Change password" : "Add password"}
          </div>
          <p className="text-xs text-muted-foreground">
            Optional. You can keep using Google or GitHub, or sign in with email and a password.
          </p>
          <div className="grid gap-2">
            <label className="space-y-1">
              <span className="text-[11px] text-muted-foreground">New password</span>
              <Input
                type="password"
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                autoComplete="new-password"
                disabled={busy === "password"}
              />
            </label>
            <label className="space-y-1">
              <span className="text-[11px] text-muted-foreground">Confirm password</span>
              <Input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                autoComplete="new-password"
                disabled={busy === "password"}
              />
            </label>
          </div>
          <div className="flex justify-end">
            <Button
              size="sm"
              variant="outline"
              disabled={busy === "password" || !newPassword || !confirmPassword}
              onClick={() => void savePassword()}
            >
              {busy === "password" ? <Spinner /> : null}
              {passwordEnabled ? "Update password" : "Add password"}
            </Button>
          </div>
        </div>

        <div className="space-y-3 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <MonitorSmartphone className="size-3.5 text-muted-foreground" />
              Devices
            </div>
            <Button
              size="xs"
              variant="ghost"
              disabled={sessionsLoading}
              onClick={() => void loadSessions()}
            >
              {sessionsLoading ? <Spinner /> : null}
              Refresh
            </Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Sessions signed in with this Rig account. Revoke a device to sign it out.
          </p>
          {sessionsLoading && sessions.length === 0 ? (
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <Spinner /> Loading devices…
            </div>
          ) : sessions.length === 0 ? (
            <div className="text-xs text-muted-foreground">No active devices found.</div>
          ) : (
            <ul className="divide-y rounded-lg border">
              {sessions.map((s) => {
                const place = devicePlace(s);
                return (
                  <li key={s.id} className="flex items-start justify-between gap-3 px-3 py-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-[13px] font-medium">
                        {deviceLabel(s)}
                        {s.current ? (
                          <span className="ml-2 text-[11px] font-normal text-muted-foreground">
                            This Mac
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-0.5 text-xs text-muted-foreground">
                        Last active {formatWhen(s.lastActiveAt)}
                        {place ? ` · ${place}` : ""}
                      </div>
                    </div>
                    {s.current ? (
                      <span className="shrink-0 text-[11px] text-muted-foreground">Current</span>
                    ) : (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy === `revoke:${s.id}`}
                        onClick={() => void revoke(s)}
                      >
                        {busy === `revoke:${s.id}` ? <Spinner /> : null}
                        Revoke
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="space-y-3 px-4 py-3">
          <div className="flex items-center gap-2 text-[13px] font-medium text-destructive">
            <Trash2 className="size-3.5" />
            Delete account
          </div>
          <p className="text-xs text-muted-foreground">
            Permanently deletes your Clerk account used by Rig on Mac and phone. Local threads on
            this Mac stay on disk.
          </p>
          <div className="flex justify-end">
            <Button size="sm" variant="destructive" onClick={() => setDeleteOpen(true)}>
              Delete account
            </Button>
          </div>
        </div>

        <Dialog
          open={deleteOpen}
          onOpenChange={(open) => {
            setDeleteOpen(open);
            if (!open) setDeleteConfirm("");
          }}
        >
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Delete Rig account?</DialogTitle>
              <DialogDescription>
                This removes your Clerk user and signs you out everywhere. Type{" "}
                <span className="font-medium text-foreground">delete</span> to confirm.
              </DialogDescription>
            </DialogHeader>
            <Input
              value={deleteConfirm}
              onChange={(e) => setDeleteConfirm(e.target.value)}
              placeholder="delete"
              autoComplete="off"
              disabled={busy === "delete"}
            />
            <DialogFooter>
              <Button variant="outline" size="sm" onClick={() => setDeleteOpen(false)}>
                Cancel
              </Button>
              <Button
                variant="destructive"
                size="sm"
                disabled={busy === "delete" || deleteConfirm.trim().toLowerCase() !== "delete"}
                onClick={() => void deleteAccount()}
              >
                {busy === "delete" ? <Spinner /> : null}
                Delete forever
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        <SecuredByClerk />
      </>
    );
  }

  return (
    <>
      <Row
        label="Rig account"
        hint={
          desktop
            ? "Google or GitHub opens in your browser so saved passwords and passkeys work. Rig signs you in when you return."
            : "Opens Clerk’s sign-in page (Google, GitHub, passkeys). You’ll come back here after. Chat stays on this computer."
        }
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={busy === "google"}
            onClick={() => void oauth("oauth_google")}
          >
            {busy === "google" ? <Spinner /> : <GoogleMark className="size-3.5" />}
            Google
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy === "github"}
            onClick={() => void oauth("oauth_github")}
          >
            {busy === "github" ? <Spinner /> : <GitHubMark className="size-3.5" />}
            GitHub
          </Button>
        </div>
      </Row>
      <SecuredByClerk />
    </>
  );
}
