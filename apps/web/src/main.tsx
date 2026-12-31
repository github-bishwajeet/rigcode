import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { installAutoConnect, pairFromLink } from "./components/mobile/pair";
import { RigClerkProvider } from "./lib/clerk";
import { savePaired, useComputers } from "./lib/computers";
import { connect, installPhoneReconnect, request } from "./lib/connection";
import { startCrashReports } from "./lib/crash";
import { desktop } from "./lib/desktop";
import { legacyPair, mobile, native, onNative, touch, web } from "./lib/native";
import { installOffline } from "./lib/offline";
import "./lib/settings"; // applies the theme before the first paint
import { installShortcuts } from "./lib/shortcuts";
import { startUsageCounts } from "./lib/usage";
import { get, set } from "./store";
import "@fontsource-variable/plus-jakarta-sans";
import "./index.css";

if (desktop) document.documentElement.classList.add("desktop", `desktop-${desktop.platform}`);
let reconnectNow: (() => void) | undefined;
if (touch) document.documentElement.classList.add("mobile");
if (web) document.documentElement.classList.add("web");
if (mobile) {
  // Upgrading from the old native screens: keep the Mac they paired with.
  const legacy = legacyPair();
  if (legacy && !useComputers.getState().computers.length)
    savePaired({ hosts: [legacy.host], port: legacy.port, token: legacy.token, name: "Mac" });
  installOffline();
  reconnectNow = installPhoneReconnect();
  // Android back: close the drawer, leave a page, open the drawer, then leave the app.
  onNative((event, data) => {
    if (event === "resume") reconnectNow?.();
    if (event === "pair" && typeof data === "string") void pairFromLink(data);
    if (event !== "back") return;
    const s = get();
    if (s.drawerOpen) return set({ drawerOpen: false });
    if (s.view !== "thread") return set({ view: "thread" });
    if (s.selectedThreadId) return set({ drawerOpen: true });
    void native("exitApp", {}).catch(() => {});
  });
}
if (!mobile) installOffline(); // keeps the queue across a reload
startCrashReports();
connect();
startUsageCounts();
installAutoConnect();
// A rigcode://pair link that opened the app (set by the shell before this ran).
const pairLink = (window as unknown as { __rigPairLink?: string }).__rigPairLink;
if (mobile && pairLink) void pairFromLink(pairLink);
installShortcuts();

/** When Rig comes back to the foreground, re-check agent sign-in without waiting for the poll. */
let focusRefresh: ReturnType<typeof setTimeout> | undefined;
window.addEventListener("focus", () => {
  clearTimeout(focusRefresh);
  focusRefresh = setTimeout(() => {
    if (get().status !== "connected") return;
    void request({ type: "providers.list", refresh: true }).catch(() => {});
  }, 400);
});

createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <RigClerkProvider>
      <App />
    </RigClerkProvider>
  </StrictMode>,
);
