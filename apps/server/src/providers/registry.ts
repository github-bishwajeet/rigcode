import type {
  ModelOption,
  ProviderCapabilities,
  ProviderId,
  ProviderStatus,
} from "@rigcode/contracts";
import { compareVersions, findBinary, parseVersion, runQuick } from "../agents/detect.js";
import type { Detection, ProviderAdapter } from "./types.js";

/** Static facts about an agent, used for detection even before Rig has an adapter for it. */
export type ProviderSpec = {
  id: ProviderId;
  name: string;
  capabilities: ProviderCapabilities;
  detect: () => Promise<Detection>;
  listModels?: () => Promise<ModelOption[]>;
};

type CliSpec = {
  names: string[];
  versionArgs?: string[];
  /** Oldest version Rig has been tested with. */
  minVersion: string;
  install: string;
  upgrade: string;
  /** Optional sign-in check; return null when unknown. */
  signedIn?: (bin: string) => Promise<boolean | null>;
  signInFix?: string;
};

/** Builds a detect() for a CLI-based agent: find binary → version → (optional) auth. */
export function cliDetector(spec: CliSpec): () => Promise<Detection> {
  return async () => {
    const bin = findBinary(spec.names);
    if (!bin)
      return {
        ok: false,
        installed: false,
        version: null,
        signedIn: null,
        detail: "Not installed",
        fix: spec.install,
      };
    const v = await runQuick(bin, spec.versionArgs ?? ["--version"]);
    const version = parseVersion(`${v.stdout}\n${v.stderr}`);
    if (!v.ok || !version)
      return {
        ok: false,
        installed: true,
        version: null,
        signedIn: null,
        detail: v.timedOut ? "Did not respond to --version" : "Could not read its version",
        fix: spec.upgrade,
      };
    if (compareVersions(version, spec.minVersion) < 0)
      return {
        ok: false,
        installed: true,
        version,
        signedIn: null,
        detail: `Version ${version} is older than ${spec.minVersion}, the oldest Rig supports`,
        fix: spec.upgrade,
      };
    const signedIn = spec.signedIn ? await spec.signedIn(bin).catch(() => null) : null;
    return {
      ok: signedIn !== false,
      installed: true,
      version,
      signedIn,
      detail: signedIn === false ? "Not signed in" : null,
      fix: signedIn === false ? (spec.signInFix ?? null) : null,
    };
  };
}

/** Agents Rig knows about but doesn't drive yet. Detected so the UI can show their status. */
export const upcomingProviders: ProviderSpec[] = [
  {
    id: "codex",
    name: "Codex",
    capabilities: { approvals: "per-tool", resume: true },
    detect: cliDetector({
      names: ["codex"],
      minVersion: "0.177.0",
      install: "npm install -g @openai/codex",
      upgrade: "npm install -g @openai/codex@latest",
    }),
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    capabilities: { approvals: "per-tool", resume: true },
    detect: cliDetector({
      names: ["gemini"],
      minVersion: "0.73.0",
      install: "npm install -g @google/gemini-cli",
      upgrade: "npm install -g @google/gemini-cli@latest",
    }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    capabilities: { approvals: "per-tool", resume: true },
    detect: cliDetector({
      names: ["opencode"],
      minVersion: "1.19.0",
      install: "npm install -g opencode-ai",
      upgrade: "npm install -g opencode-ai@latest",
    }),
  },
  {
    id: "cursor",
    name: "Cursor",
    capabilities: { approvals: "none", resume: true },
    detect: cliDetector({
      names: ["cursor-agent"],
      minVersion: "2026.1.28",
      install: "curl https://cursor.com/install -fsS | bash",
      upgrade: "cursor-agent update",
      signedIn: async (bin) => {
        const r = await runQuick(bin, ["status"]);
        const out = `${r.stdout}\n${r.stderr}`;
        if (/not logged in/i.test(out)) return false;
        if (/logged in/i.test(out)) return true;
        return null;
      },
      signInFix: "cursor-agent login",
    }),
  },
  {
    id: "pi",
    name: "Pi",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `piSpec.detect` / `detectPi` in acp.ts (pi-acp has no --version).
    // This stub keeps fake-mode registration + ORDER; the adapter overrides when present.
    detect: cliDetector({
      names: ["pi-acp"],
      minVersion: "0.0.36",
      install: "npm install -g @earendil-works/pi-coding-agent pi-acp",
      upgrade: "npm install -g @earendil-works/pi-coding-agent@latest pi-acp@latest",
      signInFix: "pi",
    }),
  },
  {
    id: "kiro",
    name: "Kiro",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `kiroSpec.detect` / `detectKiro` in acp.ts (credential heuristics).
    detect: cliDetector({
      names: ["kiro-cli"],
      minVersion: "2.28.0",
      install: "curl -fsSL https://cli.kiro.dev/install | bash",
      upgrade: "curl -fsSL https://cli.kiro.dev/install | bash",
      signInFix: "kiro-cli login",
    }),
  },
  {
    id: "fx",
    name: "fx",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `fxSpec.detect` / `detectFx` in acp.ts (credential heuristics).
    detect: cliDetector({
      names: ["fx"],
      minVersion: "0.0.6",
      install: "curl -fsSL https://fx.sh/setup.sh | bash",
      upgrade: "fx upgrade",
      signInFix: "fx login",
    }),
  },
  {
    id: "grok",
    name: "Grok",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `grokSpec.detect` / `detectGrok` in acp.ts.
    detect: cliDetector({
      names: ["grok"],
      minVersion: "1.0.0",
      install: "curl -fsSL https://x.ai/cli/install.sh | bash",
      upgrade: "grok update",
      signInFix: "grok login",
    }),
  },
  {
    id: "muse",
    name: "Muse",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `museSpec.detect` / `detectMuse` in acp.ts (muse-acp + muse).
    detect: cliDetector({
      names: ["muse-acp"],
      minVersion: "0.29.0",
      install: "curl -fsSL https://dev.meta.ai/install.sh | sh && npm install -g @brokkai/muse-acp",
      upgrade: "npm install -g @brokkai/muse-acp@latest",
      signInFix: "muse",
    }),
  },
  {
    id: "agy",
    name: "Antigravity",
    capabilities: { approvals: "per-tool", resume: true },
    // Live detection uses `agySpec.detect` / `detectAgy` in acp.ts (credential heuristics).
    detect: cliDetector({
      names: ["agy"],
      minVersion: "1.5.10",
      install: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      upgrade: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      signInFix: "agy",
    }),
  },
];

const ORDER: ProviderId[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "cursor",
  "pi",
  "kiro",
  "fx",
  "grok",
  "muse",
  "agy",
];

/** Sign-out commands Manage can open in Terminal, when the agent is installed. */
const LOGOUT: Partial<Record<ProviderId, string>> = {
  claude: "claude auth logout",
  cursor: "cursor-agent logout",
  codex: "codex logout",
  opencode: "opencode auth logout",
  kiro: "kiro-cli logout",
  fx: "fx logout",
  grok: "grok logout",
  // Gemini, Pi, Muse, Antigravity only support /logout inside their interactive UI.
};

/**
 * The command that signs each agent in, run in Terminal. Several agents keep their login where
 * Rig can't check it (a keyring, an interactive first run), so this is offered whenever a turn
 * says the agent isn't signed in, not only when detection notices.
 */
const SIGN_IN: Partial<Record<ProviderId, string>> = {
  claude: "claude auth login",
  cursor: "cursor-agent login",
  codex: "codex login",
  gemini: "gemini",
  opencode: "opencode auth login",
  pi: "pi",
  kiro: "kiro-cli login",
  fx: "fx login",
  grok: "grok login",
  muse: "muse",
  agy: "agy",
};

/** Knows every provider, which ones Rig can run, and their install/sign-in status. */
export class ProviderRegistry {
  private statuses = new Map<ProviderId, ProviderStatus>();
  /** Agents whose last turn failed for want of a sign-in, whatever detection thinks. */
  private signedOut = new Set<ProviderId>();
  private refreshing: Promise<ProviderStatus[]> | null = null;

  constructor(
    private adapters: Partial<Record<ProviderId, ProviderAdapter>>,
    private upcoming: ProviderSpec[] = upcomingProviders,
  ) {}

  adapter(id: ProviderId): ProviderAdapter | undefined {
    return this.adapters[id];
  }

  all(): [ProviderId, ProviderAdapter][] {
    return Object.entries(this.adapters) as [ProviderId, ProviderAdapter][];
  }

  /** Last known statuses (empty until the first refresh). */
  list(): ProviderStatus[] {
    return ORDER.map((id) => this.status(id)).filter((s): s is ProviderStatus => !!s);
  }

  status(id: ProviderId): ProviderStatus | undefined {
    const st = this.statuses.get(id);
    return st && this.signedOut.has(id) ? asSignedOut(st) : st;
  }

  /** What detection found, without the signed-out mark (sending a turn may still try). */
  detected(id: ProviderId): ProviderStatus | undefined {
    return this.statuses.get(id);
  }

  /**
   * A turn failed because the agent isn't signed in. Some agents' logins can't be checked from
   * outside, so detection can still say "ready"; this makes the Agents page offer Sign in until
   * the user signs in, a turn works again, or they ask Rig to check again.
   */
  markSignedOut(id: ProviderId): boolean {
    const st = this.statuses.get(id);
    if (!st?.signIn || this.signedOut.has(id)) return false;
    this.signedOut.add(id);
    return true;
  }

  /** The agent works again (a turn finished, or the user signed in or asked to check again). */
  clearSignedOut(id?: ProviderId): boolean {
    if (!id) {
      const had = this.signedOut.size > 0;
      this.signedOut.clear();
      return had;
    }
    return this.signedOut.delete(id);
  }

  /** Re-runs detection for every provider in parallel. Concurrent calls share one run. */
  refresh(): Promise<ProviderStatus[]> {
    this.refreshing ??= this.detectAll().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  async shutdown() {
    await Promise.allSettled(Object.values(this.adapters).map((a) => a?.shutdown?.()));
  }

  private async detectAll() {
    const specs = new Map<ProviderId, ProviderSpec & { supported: boolean }>();
    for (const u of this.upcoming) specs.set(u.id, { ...u, supported: false });
    for (const [id, a] of Object.entries(this.adapters) as [ProviderId, ProviderAdapter][])
      specs.set(id, {
        id,
        name: a.name,
        capabilities: a.capabilities,
        detect: () => a.detect(),
        listModels: a.listModels ? () => a.listModels?.() ?? Promise.resolve([]) : undefined,
        supported: true,
      });

    await Promise.all(
      [...specs.values()].map(async (s) => {
        const d = await withTimeout(s.detect(), 20_000).catch(
          (e): Detection => ({
            ok: false,
            installed: false,
            version: null,
            signedIn: null,
            detail: `Detection failed: ${(e as Error).message}`,
            fix: null,
            tokenUpdate: null,
          }),
        );
        // Catalog is useful even when detect isn't fully ok (e.g. bad cloud creds).
        const models =
          s.supported && s.listModels
            ? await withTimeout(s.listModels(), 10_000).catch(() => [])
            : [];
        this.statuses.set(s.id, {
          id: s.id,
          name: s.name,
          supported: s.supported,
          installed: d.installed,
          version: d.version,
          signedIn: d.signedIn,
          ready: s.supported && d.ok,
          detail: s.supported ? d.detail : (d.detail ?? "Coming in a future Rig update"),
          fix: d.fix,
          tokenUpdate: d.tokenUpdate ?? null,
          logout: d.installed ? (LOGOUT[s.id] ?? null) : null,
          signIn: d.installed && s.supported ? signInCommand(s.id, d) : null,
          capabilities: s.capabilities,
          models,
        });
      }),
    );
    return this.list();
  }
}

/** Detection's own sign-in step when it has one (it may name the exact binary), else the usual. */
function signInCommand(id: ProviderId, d: Detection): string | null {
  if (d.signedIn === false && d.fix) return d.fix;
  return SIGN_IN[id] ?? null;
}

/** How a status reads once a turn has said the agent isn't signed in. */
function asSignedOut(st: ProviderStatus): ProviderStatus {
  return {
    ...st,
    signedIn: false,
    ready: false,
    detail: "Not signed in. Sign in, then try again.",
    fix: st.signIn,
  };
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms / 1000}s`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
