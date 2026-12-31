"use client";

import type { PairingStatus } from "@rigcode/contracts";
import {
  Coffee,
  Copy,
  ExternalLink,
  Globe,
  MonitorSmartphone,
  RefreshCw,
  Smartphone,
} from "lucide-react";
import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { webPairLink } from "../lib/computers";
import { request } from "../lib/connection";

/** Settings → Mobile: LAN pairing for the phone console. */
export function MobileSettings() {
  const [status, setStatus] = useState<PairingStatus | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"load" | "toggle" | "rotate" | "relay" | "awake" | null>("load");

  const refresh = useCallback(async () => {
    try {
      const next = await request<PairingStatus>({ type: "pairing.status" });
      setStatus(next);
      if (next.pairUrl) {
        setQr(await QRCode.toDataURL(next.pairUrl, { margin: 1, width: 220 }));
      } else {
        setQr(null);
      }
    } catch (e) {
      toast.error((e as Error).message || "Couldn't load pairing status");
    }
  }, []);

  useEffect(() => {
    void (async () => {
      setBusy("load");
      await refresh();
      setBusy(null);
    })();
  }, [refresh]);

  const setEnabled = async (enabled: boolean) => {
    setBusy("toggle");
    try {
      const next = await request<PairingStatus>({ type: "pairing.setEnabled", enabled });
      setStatus(next);
      if (next.pairUrl) {
        setQr(await QRCode.toDataURL(next.pairUrl, { margin: 1, width: 220 }));
      } else {
        setQr(null);
      }
      if (next.restartRequired) {
        toast.message("Restart Rig so the phone can reach this computer on Wi‑Fi.");
      } else {
        toast.success(enabled ? "Phone pairing on" : "Phone pairing off");
      }
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setRelay = async (enabled: boolean) => {
    setBusy("relay");
    try {
      setStatus(await request<PairingStatus>({ type: "pairing.setRelay", enabled }));
      if (enabled) {
        // Connecting to the relay takes a moment; show "Online" once it has.
        setTimeout(() => void refresh(), 2500);
        toast.success("Open Rig on your phone once on this Wi‑Fi; after that it works anywhere.");
      }
      await refresh();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const setKeepAwake = async (keepAwake: boolean) => {
    setBusy("awake");
    try {
      setStatus(await request<PairingStatus>({ type: "pairing.setKeepAwake", keepAwake }));
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const rotate = async () => {
    setBusy("rotate");
    try {
      const next = await request<PairingStatus>({ type: "pairing.rotateToken" });
      setStatus(next);
      if (next.pairUrl) {
        setQr(await QRCode.toDataURL(next.pairUrl, { margin: 1, width: 220 }));
      }
      toast.success("New pairing code — rescan on the phone");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const copy = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Couldn't copy");
    }
  };

  if (busy === "load" && !status) {
    return (
      <div className="flex items-center gap-2 px-4 py-6 text-sm text-muted-foreground">
        <Spinner /> Loading…
      </div>
    );
  }

  if (!status) {
    return (
      <div className="px-4 py-6 text-sm text-muted-foreground">Pairing status unavailable.</div>
    );
  }

  const hostHint =
    status.hosts.length > 0
      ? status.hosts.map((h) => `${h}:${status.port}`).join(" · ")
      : "No LAN address yet — join Wi‑Fi, then refresh";

  return (
    <div className="divide-y">
      <div className="flex items-start justify-between gap-6 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-[13px] font-medium">
            <Smartphone className="size-3.5 text-muted-foreground" />
            Allow phones on Wi‑Fi
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Same Wi‑Fi as this Mac. Prefer signing in with the same Rig account on the phone; QR is
            the fallback.
          </p>
        </div>
        <Switch
          checked={status.enabled}
          disabled={busy === "toggle"}
          onCheckedChange={(on) => void setEnabled(on)}
        />
      </div>

      {status.enabled && (
        <div className="flex items-start justify-between gap-6 px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <Globe className="size-3.5 text-muted-foreground" />
              Reach this Mac away from Wi‑Fi
              {status.relay?.enabled && (
                <span
                  className={
                    status.relay.connected
                      ? "rounded-full bg-emerald-500/12 px-1.5 py-px text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                      : "rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground"
                  }
                >
                  {status.relay.connected ? "Online" : "Connecting"}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Paired phones connect through the Rig relay when they aren't on this Wi‑Fi. Messages
              and images are end-to-end encrypted, so the relay can't read them.
            </p>
          </div>
          <Switch
            checked={status.relay?.enabled ?? false}
            disabled={busy === "relay"}
            onCheckedChange={(on) => void setRelay(on)}
          />
        </div>
      )}

      {status.enabled && status.relay?.enabled && (
        <div className="flex items-start justify-between gap-6 px-4 py-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <Coffee className="size-3.5 text-muted-foreground" />
              Keep this Mac awake
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              While plugged in, this Mac won't fall asleep, so your phone can reach it any time.
              Agents that are working keep it awake on battery too. A closed lid still sleeps unless
              a display is connected.
            </p>
          </div>
          <Switch
            checked={status.relay.keepAwake ?? true}
            disabled={busy === "awake"}
            onCheckedChange={(on) => void setKeepAwake(on)}
          />
        </div>
      )}

      {status.enabled && status.relay?.enabled && status.pairUrl && (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1 basis-56">
            <div className="flex items-center gap-2 text-[13px] font-medium">
              <MonitorSmartphone className="size-3.5 text-muted-foreground" />
              Use Rig in a browser
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Open this link in any browser, on any computer or phone, and Rig on the web connects
              to this Mac through the relay. Anyone with the link can use Rig here, so keep it to
              yourself. New code below turns every old link off.
            </p>
          </div>
          <div className="ml-auto flex shrink-0 gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void copy(webPairLink(status.pairUrl!), "Browser link")}
            >
              <Copy /> Copy link
            </Button>
            <Button size="sm" variant="outline" asChild>
              <a href={webPairLink(status.pairUrl)} target="_blank" rel="noreferrer">
                <ExternalLink /> Open
              </a>
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-3 px-4 py-3">
        <div className="text-[13px] font-medium">This computer on the network</div>
        <p className="text-xs text-muted-foreground">{hostHint}</p>
        <p className="text-xs text-muted-foreground">
          Bind: {status.bind === "lan" ? "LAN (phones can connect)" : "this computer only"}
          {status.restartRequired ? " · restart Rig to apply" : ""}
        </p>
      </div>

      {status.enabled ? (
        <div className="flex flex-col gap-4 px-4 py-3 sm:flex-row sm:items-start">
          <div className="min-w-0 flex-1 space-y-3">
            <div className="text-[13px] font-medium">Pairing code</div>
            {status.token ? (
              <div className="flex flex-wrap items-center gap-2">
                <code className="rounded-md bg-muted px-2 py-1 font-mono text-sm tracking-wide">
                  {status.token}
                </code>
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => void copy(status.token!, "Code")}
                >
                  <Copy className="size-3.5" />
                  Copy
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy === "rotate"}
                  onClick={() => void rotate()}
                >
                  {busy === "rotate" ? <Spinner /> : <RefreshCw className="size-3.5" />}
                  New code
                </Button>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">
                Pairing secrets are only shown in the desktop app on this Mac.
              </p>
            )}
            {status.pairUrl ? (
              <button
                type="button"
                className="block max-w-full truncate text-left font-mono text-[11px] text-muted-foreground hover:text-foreground"
                title={status.pairUrl}
                onClick={() => void copy(status.pairUrl!, "Pair link")}
              >
                {status.pairUrl}
              </button>
            ) : null}
          </div>
          {qr ? (
            <div className="shrink-0 rounded-xl border bg-white p-2">
              <img src={qr} alt="Pairing QR code" className="size-[140px]" />
            </div>
          ) : null}
        </div>
      ) : (
        <div className="px-4 py-3 text-xs text-muted-foreground">
          Turn on Allow phones on Wi‑Fi to show a QR code and pairing code for Rig Mobile.
        </div>
      )}
    </div>
  );
}
