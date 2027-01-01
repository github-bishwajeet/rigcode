import {
  activeComputer,
  forget,
  noteMove,
  type PairCode,
  parsePairCode,
  sameComputer,
  savePaired,
  THIS_MAC,
  useComputers,
} from "@/lib/computers";
import { reconnect } from "@/lib/connection";
import { hasNative, mobile, native, web } from "@/lib/native";
import { carryOver, clearPhoneCache, dropOutbox } from "@/lib/offline";
import { get, showToast } from "../../store";
import { confirmAction, confirmReady } from "../confirm";

/** Pairs with the Mac in a scanned or pasted code and connects to it. */
export function pairWithCode(raw: string): boolean {
  const parsed = parsePairCode(raw);
  if (!parsed) {
    showToast(
      "That isn't a Rig pairing code. On your computer, open Rig and go to Settings → Mobile.",
    );
    return false;
  }
  if (web && !parsed.relay) {
    showToast(
      "This computer can't be reached from a browser yet. On it, open Rig → Settings → Mobile, turn on Reach this Mac away from Wi‑Fi, then copy the browser link again.",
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

/**
 * Whether to pair with what a link holds. A link can come from anywhere (a web page, a message,
 * another app), so it's always asked first, unless it's exactly the keys of a computer already
 * saved here (then it only switches to it, which changes nothing it could take over).
 */
async function confirmLinkPairing(parsed: PairCode): Promise<boolean> {
  const { computers } = useComputers.getState();
  const same = sameComputer(computers, parsed);
  const identical =
    !!same &&
    !!parsed.relay &&
    same.relay?.room === parsed.relay.room &&
    same.relay.secret === parsed.relay.secret &&
    (!parsed.lan || same.lan === parsed.lan);
  if (identical) return true;
  const current = activeComputer();
  const switching = current && current.id !== same?.id;
  await confirmReady();
  return confirmAction({
    title: `Connect to ${parsed.name}?`,
    description: `Only continue if this link came from Rig on your own computer. ${
      web ? "This browser" : "This phone"
    } will see its projects and threads and can run its agents.${
      switching ? ` It switches from ${current.name} to ${parsed.name}.` : ""
    }`,
    confirmLabel: "Connect",
  });
}

/**
 * A pairing link that opened the app (`rigcode://pair?…`, from the camera app, a message or a
 * web page): asks first, then pairs.
 */
export async function pairFromLink(raw: string): Promise<boolean> {
  const parsed = parsePairCode(raw);
  if (!parsed) return pairWithCode(raw); // shows why it isn't a pairing code
  if (!(await confirmLinkPairing(parsed))) return false;
  return pairWithCode(raw);
}

/**
 * Rig on the web opened from a computer's browser link (`#pair=…`): checks it's wanted, then
 * pairs. The link leaves the address bar and the history either way, since it holds the keys to
 * that computer.
 */
export async function pairFromWebLink(): Promise<void> {
  if (!web) return;
  const raw = new URLSearchParams(location.hash.slice(1)).get("pair");
  if (!raw) return;
  history.replaceState(history.state, "", location.pathname + location.search);
  if (!parsePairCode(raw)) {
    showToast("That browser link is incomplete. Copy it again from Rig on your computer.");
    return;
  }
  await pairFromLink(raw);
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
  // Found on the Wi‑Fi, but the account alone isn't a key: Rig never sends a sign-in to a
  // computer that hasn't proven it's the one this phone paired with. A computer already paired
  // here just connects (its encrypted handshake proves it); a new one needs its code scanned.
  const { computers } = useComputers.getState();
  const known = computers.find(
    (c) => !c.cloud && (c.lan || c.relay) && c.hosts.includes(hit.host) && c.port === hit.port,
  );
  if (!known) {
    if (!quiet)
      showToast(
        `Found ${hit.name} on this Wi‑Fi. To connect, open Rig → Settings → Mobile there and scan the code.`,
        "info",
      );
    return false;
  }
  if (useComputers.getState().activeId !== known.id) switchComputer(known.id);
  else reconnect();
  if (!quiet) showToast(`Connecting to ${known.name}`, "info");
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

/**
 * Desktop app: points this window at one of this Mac's cloud computers, or back at this Mac
 * (`null`). They share projects and threads, so unsent drafts and queued messages carry over.
 */
export function switchEnvironment(id: string | null) {
  if (useComputers.getState().activeId === id) return;
  noteMove(id ?? THIS_MAC, false);
  useComputers.setState({ activeId: id, problem: null });
  carryOver();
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
