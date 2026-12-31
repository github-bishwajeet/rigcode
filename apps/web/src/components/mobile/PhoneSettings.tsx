import { Check, CloudIcon, Laptop, LogOut, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useComputers } from "@/lib/computers";
import { request } from "@/lib/connection";
import { hasNative, type NativeAccount, native, thisDevice, web } from "@/lib/native";
import { get, showToast, useRig } from "../../store";
import { confirmAction } from "../confirm";
import { GitHubMark, GoogleMark, PairControls } from "./PairPhone";
import { findWithAccount, forgetComputer, switchComputer } from "./pair";

/** Phone app: the computers this phone paired with, and pairing another. */
export function ComputersSettings() {
  const computers = useComputers((s) => s.computers);
  const activeId = useComputers((s) => s.activeId);
  const problem = useComputers((s) => s.problem);
  const status = useRig((s) => s.status);

  const forget = async (id: string, name: string) => {
    const ok = await confirmAction({
      title: `Forget ${name}?`,
      description: `Its threads disappear from this ${thisDevice}. Nothing changes on that computer.`,
      confirmLabel: "Forget",
      destructive: true,
    });
    if (ok) forgetComputer(id);
  };

  return (
    <>
      {computers.map((c) => {
        const active = c.id === activeId;
        return (
          <div key={c.id} className="flex items-center gap-3 px-4 py-3">
            {c.cloud ? (
              <CloudIcon className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <Laptop className="size-4 shrink-0 text-muted-foreground" />
            )}
            <div className="min-w-0 flex-1">
              <div className="truncate text-[13px] font-medium">{c.name}</div>
              <div className="truncate text-xs text-muted-foreground">
                {active
                  ? status === "connected"
                    ? c.cloud
                      ? "Connected to the cloud computer"
                      : c.lastHost === "relay"
                        ? "Connected through the Rig relay (end-to-end encrypted)"
                        : `Connected at ${c.lastHost ?? c.hosts[0]}${c.token ? "" : " · through your account"}`
                    : status === "connecting"
                      ? "Connecting…"
                      : (problem ?? "Offline")
                  : c.cloud
                    ? "Cloud computer (GitHub Codespace) · wakes when you use it"
                    : web || !c.hosts[0]
                      ? "Through the Rig relay"
                      : `${c.hosts[0]}:${c.port}`}
              </div>
            </div>
            {active && status === "connected" ? (
              <Check className="size-4 shrink-0 text-emerald-500" />
            ) : active && status === "connecting" ? (
              <Spinner className="size-4 shrink-0 text-muted-foreground" />
            ) : (
              <Button variant="outline" size="xs" onClick={() => switchComputer(c.id)}>
                {active ? "Retry" : "Use"}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Forget ${c.name}`}
              onClick={() => void forget(c.id, c.name)}
            >
              <Trash2 />
            </Button>
          </div>
        );
      })}
      <div className="px-4 py-4">
        {computers.length === 0 && (
          <p className="mb-3 text-xs text-muted-foreground">
            {web
              ? "On your Mac or PC, open Rig, go to Settings → Mobile, turn on Allow phones on Wi‑Fi and Reach this Mac away from Wi‑Fi, then open its browser link here or paste it below."
              : "On your Mac or PC, open Rig, go to Settings → Mobile and turn on Allow phones on Wi‑Fi. Then scan the QR code it shows."}
          </p>
        )}
        <PairControls />
      </div>
    </>
  );
}

/** Deleting the account without the app, for the store listing and anyone who uninstalled. */
const DELETE_PAGE = "https://rig.jeetstack.com/delete-account";

/** Phone app: Google / GitHub sign-in runs natively (Google blocks sign-in inside web views). */
export function PhoneAccountSettings() {
  const [account, setAccount] = useState<NativeAccount | null>(null);
  const [busy, setBusy] = useState<"google" | "github" | "out" | "delete" | null>(null);

  useEffect(() => {
    if (!hasNative()) return;
    void native("account", {})
      .then(setAccount)
      .catch(() => setAccount({ signedIn: false, userId: null, email: null }));
  }, []);

  if (!hasNative())
    return (
      <div className="px-4 py-3 text-xs text-muted-foreground">
        {web
          ? "Nothing to sign in to here. Your Rig account lives in Rig on your computer; this browser reaches that computer with its browser link instead."
          : "Sign in with Google or GitHub in the Rig phone app."}
      </div>
    );
  if (!account)
    return (
      <div className="flex items-center gap-2 px-4 py-3 text-xs text-muted-foreground">
        <Spinner /> Checking your account…
      </div>
    );

  const signIn = async (provider: "google" | "github") => {
    setBusy(provider);
    try {
      const next = await native("signIn", { provider });
      setAccount(next);
      if (next.signedIn) void findWithAccount(true);
    } catch (err) {
      showToast((err as Error).message);
    }
    setBusy(null);
  };

  const deleteAccount = async () => {
    const ok = await confirmAction({
      title: "Delete your Rig account?",
      description:
        "This deletes the account and signs you out on every device. It can't be undone. Threads stay on your computers, and pairing by QR code keeps working.",
      confirmLabel: "Delete account",
      destructive: true,
    });
    if (!ok) return;
    setBusy("delete");
    try {
      // A computer signed into this account deletes it the same way its Settings → Account does,
      // and lets go of it too. Otherwise (or if that computer can't) the phone asks Clerk itself.
      let done = false;
      if (get().status === "connected") {
        const clerkJwt = await native("token", {}).catch(() => null);
        if (clerkJwt)
          done = await request({ type: "account.delete", clerkJwt }).then(
            () => true,
            () => false,
          );
      }
      setAccount(
        done
          ? await native("signOut", {}).catch(() => ({
              signedIn: false,
              userId: null,
              email: null,
            }))
          : await native("deleteAccount", {}),
      );
      showToast("Account deleted", "info");
    } catch (err) {
      showToast((err as Error).message);
    }
    setBusy(null);
  };

  if (account.signedIn)
    return (
      <>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 basis-48">
            <div className="truncate text-[13px] font-medium">{account.email ?? "Signed in"}</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Rig finds a computer signed into this account on your Wi‑Fi by itself.
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto"
            disabled={!!busy}
            onClick={async () => {
              setBusy("out");
              setAccount(await native("signOut", {}).catch(() => account));
              setBusy(null);
            }}
          >
            {busy === "out" ? <Spinner /> : <LogOut />} Sign out
          </Button>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
          <div className="min-w-0 flex-1 basis-48">
            <div className="text-[13px] font-medium">Delete account</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              Removes your Rig account for good. You can also delete it at{" "}
              <a
                href={DELETE_PAGE}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                rig.jeetstack.com/delete-account
              </a>
              .
            </div>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="ml-auto text-destructive"
            disabled={!!busy}
            onClick={() => void deleteAccount()}
          >
            {busy === "delete" ? <Spinner /> : <Trash2 />} Delete
          </Button>
        </div>
      </>
    );

  return (
    <div className="space-y-2 px-4 py-4">
      <p className="text-xs text-muted-foreground">
        Optional. Use the same Google or GitHub account as Rig on your Mac or PC and this phone
        connects to it on your Wi‑Fi without scanning.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={!!busy} onClick={() => void signIn("google")}>
          {busy === "google" ? <Spinner /> : <GoogleMark />} Continue with Google
        </Button>
        <Button variant="outline" disabled={!!busy} onClick={() => void signIn("github")}>
          {busy === "github" ? <Spinner /> : <GitHubMark />} Continue with GitHub
        </Button>
      </div>
    </div>
  );
}
