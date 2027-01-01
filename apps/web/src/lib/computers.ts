import { create } from "zustand";
import { mobile } from "./native";

/** A Mac the phone app paired with (QR / pairing code) or found through the same Rig account. */
export type Computer = {
  id: string;
  name: string;
  hosts: string[];
  port: number;
  /**
   * Pairing code from the computer. Only tells pairing links apart now: it isn't sent anywhere.
   * Empty for computers paired from a browser link or found through the account.
   */
  token: string;
  /** Keys the encrypted connection on the Wi‑Fi (`lan=` in the pairing link, Rig 1.5 and later). */
  lan?: string;
  /** Address that answered last time; tried first. "relay" when the relay did. */
  lastHost?: string;
  /** Rig relay room and key, for reaching the Mac away from its Wi‑Fi. */
  relay?: { room: string; secret: string };
  pairedAt: number;
  /** A project's cloud computer (a GitHub Codespace), learned from the computer it belongs to. */
  cloud?: {
    /** The computer that set it up. */
    from: string;
    projectId: string;
    codespace: string;
    account: string;
    autoSwitch: boolean;
  };
};

/**
 * The desktop app's own computer, as the `from` of its cloud computers. The desktop keeps no
 * entry for itself: no active computer there means this Mac.
 */
export const THIS_MAC = "this-mac";

const KEY = "rig.computers";
const ACTIVE = "rig.computer";

function load(): Computer[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as Computer[];
    if (!Array.isArray(list)) return [];
    // Rig 1.4 and earlier kept the computer's GitHub token on cloud entries: drop it for good.
    if (!list.some((c) => c.cloud && "githubToken" in c.cloud)) return list;
    const clean = list.map((c) => {
      if (!c.cloud) return c;
      const { githubToken: _, ...cloud } = c.cloud as Computer["cloud"] & { githubToken?: string };
      return { ...c, cloud: cloud as NonNullable<Computer["cloud"]> };
    });
    localStorage.setItem(KEY, JSON.stringify(clean));
    return clean;
  } catch {
    return [];
  }
}

type State = {
  computers: Computer[];
  activeId: string | null;
  /** Why the active Mac can't be used right now, for the banner and Settings. */
  problem: string | null;
};

export const useComputers = create<State>(() => {
  const computers = load();
  const saved = localStorage.getItem(ACTIVE);
  return {
    computers,
    // The desktop app always opens on this Mac; a cloud computer is picked from the header.
    activeId: !mobile
      ? null
      : computers.some((c) => c.id === saved)
        ? saved
        : (computers[0]?.id ?? null),
    problem: null,
  };
});

useComputers.subscribe((s) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(s.computers));
    if (s.activeId) localStorage.setItem(ACTIVE, s.activeId);
    else localStorage.removeItem(ACTIVE);
  } catch {
    // storage full: pairing still works for this session
  }
});

export const activeComputer = () => {
  const s = useComputers.getState();
  return s.computers.find((c) => c.id === s.activeId) ?? null;
};

export type PairCode = Omit<Computer, "id" | "pairedAt">;

/** Where Rig on the web lives; its links carry the pairing link after `#pair=`. */
export const WEB_ORIGIN = "https://app.rig.jeetstack.com";

/**
 * The browser link for a pairing link. The pairing link sits in the #fragment, which browsers
 * never send to the site. A browser only ever uses the relay, so the link carries only the relay
 * room and key (and the name): not the computer's addresses, pairing code or LAN key.
 */
export const webPairLink = (pairUrl: string) => {
  let inner = pairUrl;
  try {
    const q = new URL(pairUrl).searchParams;
    const keep = new URLSearchParams();
    for (const k of ["relay", "key", "name"]) {
      const v = q.get(k);
      if (v) keep.set(k, v);
    }
    inner = `rigcode://pair?${keep}`;
  } catch {}
  return `${WEB_ORIGIN}/#pair=${encodeURIComponent(inner)}`;
};

/**
 * Reads the QR / link from desktop Settings → Mobile: `rigcode://pair?host=…&port=…&token=…`.
 * `host` may list several addresses separated by commas. A Rig on the web link
 * (`https://app.rig.jeetstack.com/#pair=<that link>`) works too.
 */
export function parsePairCode(raw: string): PairCode | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol === "https:" || url.protocol === "http:") {
    const inner = new URLSearchParams(url.hash.slice(1)).get("pair") ?? "";
    return inner.startsWith("rigcode:") ? parsePairCode(inner) : null;
  }
  if (!["rigcode:", "ai.rigcode.mobile:"].includes(url.protocol)) return null;
  const q = url.searchParams;
  const hosts = (q.get("host") ?? q.get("h") ?? "")
    .split(",")
    .map((h) => h.trim())
    .filter((h) => /^[\w.:-]+$/.test(h));
  const port = Number(q.get("port") ?? q.get("p") ?? 4580);
  const token = q.get("token") ?? q.get("t") ?? "";
  const room = q.get("relay") ?? "";
  const secret = q.get("key") ?? "";
  const relay =
    /^[\w-]{22,64}$/.test(room) && /^[\w-]{43,}$/.test(secret) ? { room, secret } : undefined;
  const lan = q.get("lan") ?? "";
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  // A link for the Wi‑Fi has the addresses and code; a browser link only the relay's keys.
  if (!(hosts.length && token) && !relay) return null;
  return {
    hosts: relay && !token ? [] : hosts,
    port,
    token: hosts.length ? token : "",
    name: (q.get("name") ?? q.get("n") ?? "").slice(0, 60) || "Computer",
    ...(relay ? { relay } : {}),
    ...(/^[\w-]{43,}$/.test(lan) ? { lan } : {}),
  };
}

/**
 * The saved computer a pairing link is for, if any: the same relay room (one per computer), or
 * the same pairing code at an address in common. Sharing an address alone isn't enough (another
 * computer can have it on another network, or take it over), and a different computer's keys are
 * never overwritten by a link.
 */
export function sameComputer(computers: Computer[], p: PairCode): Computer | undefined {
  return (
    (p.relay && computers.find((c) => !c.cloud && c.relay?.room === p.relay?.room)) ||
    (p.token
      ? computers.find(
          (c) => !c.cloud && c.token === p.token && c.hosts.some((h) => p.hosts.includes(h)),
        )
      : undefined)
  );
}

/** Adds (or refreshes) a computer and makes it the one the app uses. */
export function savePaired(p: PairCode): Computer {
  const s = useComputers.getState();
  const same = sameComputer(s.computers, p);
  const computer: Computer = {
    ...p,
    name: (p.name === "Mac" || p.name === "Computer") && same ? same.name : p.name,
    // Only the same computer's link fills in what this one leaves out.
    token: p.token || same?.token || "",
    hosts: p.hosts.length ? p.hosts : (same?.hosts ?? []),
    port: p.hosts.length ? p.port : (same?.port ?? p.port),
    relay: p.relay ?? same?.relay,
    lan: p.lan ?? same?.lan,
    id: same?.id ?? crypto.randomUUID(),
    pairedAt: Date.now(),
  };
  useComputers.setState({
    computers: [computer, ...s.computers.filter((c) => c.id !== computer.id)],
    activeId: computer.id,
    problem: null,
  });
  return computer;
}

export function forget(id: string) {
  const s = useComputers.getState();
  // Its cloud computers go too: they came from it.
  const computers = s.computers.filter((c) => c.id !== id && c.cloud?.from !== id);
  const stillThere = computers.some((c) => c.id === s.activeId);
  useComputers.setState({
    computers,
    activeId: stillThere
      ? s.activeId
      : (computers.find((c) => !c.cloud)?.id ?? computers[0]?.id ?? null),
    problem: null,
  });
}

export function updateComputer(id: string, patch: Partial<Computer>) {
  useComputers.setState((s) => ({
    computers: s.computers.map((c) => (c.id === id ? { ...c, ...patch } : c)),
  }));
}

/** The cloud computers `fromId` has, as phone entries (added, refreshed, or dropped when gone). */
export function saveCloudComputers(
  fromId: string,
  list: {
    projectId: string;
    name: string;
    relay: { room: string; secret: string };
    codespace: string;
    account: string;
    /** Sent by Rig 1.4 and earlier; never kept. */
    githubToken?: string;
    autoSwitch: boolean;
  }[],
) {
  useComputers.setState((s) => {
    const others = s.computers.filter((c) => c.cloud?.from !== fromId);
    const mine = list.map((x): Computer => {
      // One cloud computer for all projects (0.6.87 and later); older Rigs had one per project.
      const id = x.projectId === "all" ? `cloud-${fromId}` : `cloud-${x.projectId}`;
      const had = s.computers.find((c) => c.id === id);
      return {
        id,
        name: x.name,
        hosts: [],
        port: 0,
        token: "",
        lastHost: "relay",
        relay: x.relay,
        pairedAt: had?.pairedAt ?? Date.now(),
        cloud: {
          from: fromId,
          projectId: x.projectId,
          codespace: x.codespace,
          account: x.account,
          autoSwitch: x.autoSwitch,
        },
      };
    });
    const next = [...others, ...mine];
    const same = JSON.stringify(next) === JSON.stringify(s.computers);
    return same ? s : { computers: next };
  });
}

/** Cloud computers that stand in for this computer. */
export const cloudsOf = (computers: Computer[], id: string | null) =>
  computers.filter((c) => c.cloud && c.cloud.from === id);

/**
 * Whether Rig moved to `id` by itself (its computer went offline), and nobody has worked there
 * since. Only then does it move back by itself when the computer returns: once someone sends a
 * message or picks an environment, it's theirs to leave.
 */
let autoMoved: { id: string; at: number } | null = null;
let workedAt = 0;

export function noteMove(id: string, byItself: boolean) {
  autoMoved = byItself ? { id, at: Date.now() } : null;
}

/** Someone did something on the current environment (sent a message, answered an approval…). */
export function noteWork() {
  workedAt = Date.now();
}

export const untouchedSinceAutoMove = (id: string) =>
  autoMoved?.id === id && workedAt < autoMoved.at;
