import { forget, noteMove, parsePairCode, savePaired, useComputers } from "@/lib/computers";
import { reconnect } from "@/lib/connection";
import { hasNative, mobile, native } from "@/lib/native";
import { carryOver, clearPhoneCache, dropOutbox } from "@/lib/offline";
import { get, showToast } from "../../store";

/** Pairs with the Mac in a scanned or pasted code and connects to it. */
export function pairWithCode(raw: string): boolean {
  const parsed = parsePairCode(raw);
  if (!parsed) {
    showToast(
      "That isn't a Rig pairing code. On your computer, open Rig and go to Settings → Mobile.",
    );
    return false;
  }
  const before = useComputers.getState().activeId;
  const computer = savePaired(parsed);
  if (before && computer.id !== before) clearPhoneCache(before);
  reconnect();
  showToast(`Paired with ${computer.name}`, "info");
  return true;
}

/** Opens the camera; pairs if a Rig code was scanned. */
export async function scanAndPair(): Promise<boolean> {
  const text = await native("scanQr", {});
  return text ? pairWithCode(text) : false;
}

/**
 * Finds a Mac signed into the same Rig account on this Wi‑Fi and connects to it.
 * `quiet` skips the "not found" message (automatic tries at launch).
 */
export async function findWithAccount(quiet = false): Promise<boolean> {
  if (!hasNative()) return false;
  const account = await native("account", {}).catch(() => null);
  if (!account?.signedIn) {
    if (!quiet) showToast("Sign in with Google or GitHub first (Settings → Account).");
    return false;
  }
  const hit = await native("discover", {}).catch(() => null);
  if (!hit) {
    if (!quiet)
      showToast(
        "No computer found. Sign into the same account in Rig on your Mac or PC, with both on the same Wi‑Fi. Some office Wi‑Fi keeps devices apart; scan the code in Settings → Mobile on your computer instead.",
      );
    return false;
  }
  const before = useComputers.getState().activeId;
  const computer = savePaired({ hosts: [hit.host], port: hit.port, token: "", name: hit.name });
  if (before && computer.id !== before) clearPhoneCache(before);
  reconnect();
  if (!quiet) showToast(`Connected to ${computer.name}`, "info");
  return true;
}

/**
 * Moves the phone to another computer. Between a computer and its own cloud computer (the same
 * projects and threads, by the same ids) nothing is set aside: what's queued goes to whichever
 * one the phone is on, and the saved projects and threads stay on screen while it connects.
 */
export function switchComputer(id: string, byItself = false) {
  noteMove(id, byItself);
  const { activeId: before, computers } = useComputers.getState();
  if (before !== id) {
    const from = computers.find((c) => c.id === before);
    const to = computers.find((c) => c.id === id);
    const family =
      !!from &&
      !!to &&
      (to.cloud?.from === from.id || from.cloud?.from === to.id) &&
      (to.cloud ?? from.cloud)?.projectId === "all";
    useComputers.setState({ activeId: id, problem: null });
    if (family) carryOver();
    else clearPhoneCache(before);
  }
  reconnect();
}

export function forgetComputer(id: string) {
  const { activeId: before, computers } = useComputers.getState();
  const gone = computers.filter((c) => c.id === id || c.cloud?.from === id).map((c) => c.id);
  forget(id); // also drops its cloud computers, which may have been the active one
  for (const g of gone) dropOutbox(g);
  if (useComputers.getState().activeId !== before) clearPhoneCache(null);
  reconnect();
}

let autoTried = false;

/**
 * Signed in with the same account as the Mac: find it without asking, once at launch when
 * there's no Mac yet or the saved one doesn't answer.
 */
export function installAutoConnect() {
  if (!mobile || !hasNative()) return;
  setTimeout(() => {
    if (autoTried || get().status === "connected") return;
    autoTried = true;
    void findWithAccount(true);
  }, 4000);
}
