import { spawnSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SecretInfo, SecretScope, SecretSource, VaultBackend } from "@rigcode/contracts";

/**
 * Rig's secrets vault: API keys and tokens the person shared in chat or added in Settings, kept
 * only on this computer so agents can use them by name in every thread, without the key ever
 * going to a model provider or into saved history.
 *
 * - The entries are encrypted at rest with AES-256-GCM in `<data dir>/vault.enc` (0600).
 * - The 32-byte key lives outside the data folder where the system offers a place for it: the
 *   macOS login Keychain, or Windows DPAPI (tied to this Windows user). Elsewhere (Linux, cloud
 *   computers) it's `<data dir>/vault.key`, readable only by this user: that keeps the vault out
 *   of anything that copies the data file alone, but anyone who can read both files as this user
 *   can open it.
 * - Values never leave this process except to agents' environments, `rig-secret` (folder-bound
 *   agent keys) and "Reveal" in this computer's own window.
 */

export type VaultEntry = {
  id: string;
  name: string;
  service: string;
  note: string;
  value: string;
  scope: SecretScope;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  source: SecretSource;
};

/** An env-var style name: what agents use the secret by. */
export const SECRET_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/**
 * Variables agents sign in with. Setting one in an agent's environment would change how the
 * agent itself signs in (Claude Code would bill an API key instead of the person's plan), so
 * these are left out of the environment; agents get them with `$(rig-secret get NAME)`.
 */
const AGENT_AUTH_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "XAI_API_KEY",
  "CURSOR_API_KEY",
  "AWS_BEARER_TOKEN_BEDROCK",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
]);
const BEDROCK_AWS = new Set([
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_PROFILE",
]);

/** Whether `name` stays out of agents' environments (see AGENT_AUTH_ENV). */
export function heldFromEnv(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (AGENT_AUTH_ENV.has(name)) return true;
  // Claude Code on Bedrock signs in with the AWS variables.
  return BEDROCK_AWS.has(name) && !!env.CLAUDE_CODE_USE_BEDROCK;
}

/** Names whose values aren't secret (a region), so they aren't masked in output. */
export const PLAIN_NAME = /(?:^|_)(?:REGION|DEFAULT_REGION)$/;

const KEYCHAIN_ACCOUNT = "rig";
const AAD = Buffer.from("rig-vault-v1");

type Sealed = { v: 1; backend: VaultBackend; iv: string; tag: string; data: string };

const BACKEND_LABELS: Record<VaultBackend, string> = {
  keychain: "Encrypted on this computer. The key is in your macOS Keychain.",
  dpapi: "Encrypted on this computer. The key is protected by your Windows sign-in.",
  file: "Encrypted on this computer. The key is a file in Rig's data folder that only you can read.",
};

function writePrivate(file: string, data: string | Buffer) {
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {}
  renameSync(tmp, file);
}

/** Where the vault key is kept. Throws when that place can't be used. */
type KeyStore = { load(): Buffer | null; save(key: Buffer): void; remove(): void };

function keychainStore(service: string): KeyStore {
  return {
    load() {
      const r = spawnSync(
        "security",
        ["find-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT, "-w"],
        { encoding: "utf8", timeout: 15_000 },
      );
      if (r.error) throw r.error;
      // 44: no such item.
      if (r.status === 44) return null;
      if (r.status !== 0)
        throw new Error(r.stderr.trim() || `security exited with ${r.status ?? "a signal"}`);
      const hex = r.stdout.trim();
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("The Keychain item isn't a Rig vault key");
      return Buffer.from(hex, "hex");
    },
    save(key) {
      // Through stdin, so the key never shows in the process list.
      const quote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
      const r = spawnSync("security", ["-i"], {
        input: `add-generic-password -U -s ${quote(service)} -a ${KEYCHAIN_ACCOUNT} -l ${quote(service)} -D ${quote("Rig secrets vault key")} -w ${key.toString("hex")}\n`,
        encoding: "utf8",
        timeout: 15_000,
      });
      if (r.error) throw r.error;
      if (r.status !== 0 || /error/i.test(r.stderr))
        throw new Error(r.stderr.trim() || "Couldn't save the key in the Keychain");
      // Read it back: a locked or unavailable Keychain may accept the command and keep nothing.
      const back = this.load();
      if (!back?.equals(key)) throw new Error("The Keychain didn't keep the key");
    },
    remove() {
      spawnSync("security", ["delete-generic-password", "-s", service, "-a", KEYCHAIN_ACCOUNT], {
        timeout: 15_000,
        stdio: "ignore",
      });
    },
  };
}

function dpapiStore(file: string): KeyStore {
  const ps = (script: string, input: string) => {
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      input,
      encoding: "utf8",
      timeout: 30_000,
      windowsHide: true,
    });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(r.stderr.trim() || "PowerShell failed");
    return r.stdout.trim();
  };
  const call = (fn: "Protect" | "Unprotect") =>
    `Add-Type -AssemblyName System.Security; $in = [Console]::In.ReadToEnd().Trim(); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${fn}([Convert]::FromBase64String($in), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  return {
    load() {
      if (!existsSync(file)) return null;
      const key = Buffer.from(ps(call("Unprotect"), readFileSync(file, "utf8").trim()), "base64");
      if (key.length !== 32) throw new Error("The protected key file is damaged");
      return key;
    },
    save(key) {
      writePrivate(file, ps(call("Protect"), key.toString("base64")));
      if (!this.load()?.equals(key)) throw new Error("Windows didn't keep the key");
    },
    remove() {
      rmSync(file, { force: true });
    },
  };
}

function fileStore(file: string): KeyStore {
  return {
    load() {
      if (!existsSync(file)) return null;
      const hex = readFileSync(file, "utf8").trim();
      if (!/^[0-9a-f]{64}$/.test(hex)) throw new Error("The vault key file is damaged");
      return Buffer.from(hex, "hex");
    },
    save(key) {
      writePrivate(file, key.toString("hex"));
    },
    remove() {
      rmSync(file, { force: true });
    },
  };
}

export type VaultOptions = {
  /** Where the key goes for a new vault. Default: Keychain on macOS, DPAPI on Windows, else file. */
  backend?: VaultBackend;
  /** macOS Keychain service name (tests use their own). Default RIG_VAULT_KEYCHAIN_SERVICE or "Rig vault". */
  keychainService?: string;
};

function defaultBackend(): VaultBackend {
  const forced = process.env.RIG_VAULT_BACKEND;
  if (forced === "file" || forced === "keychain" || forced === "dpapi") return forced;
  if (process.platform === "darwin") return "keychain";
  if (process.platform === "win32") return "dpapi";
  return "file";
}

export class Vault {
  readonly file: string;
  private entries: VaultEntry[] | null = null;
  private key: Buffer | null = null;
  private usedBackend: VaultBackend | null = null;
  private error: string | null = null;
  private listeners = new Set<() => void>();
  private touchTimer: NodeJS.Timeout | null = null;
  /** Bumped on every change, so caches (masking, agents' environments) know to refresh. */
  version = 0;

  constructor(
    readonly dir: string,
    private opts: VaultOptions = {},
  ) {
    this.file = join(dir, "vault.enc");
  }

  private store(backend: VaultBackend): KeyStore {
    if (backend === "keychain")
      return keychainStore(
        this.opts.keychainService ?? process.env.RIG_VAULT_KEYCHAIN_SERVICE ?? "Rig vault",
      );
    if (backend === "dpapi") return dpapiStore(join(this.dir, "vault.key.dpapi"));
    return fileStore(join(this.dir, "vault.key"));
  }

  /** Whether anything was ever saved (opening an empty vault never touches the Keychain). */
  get exists() {
    return existsSync(this.file);
  }

  /** Loaded entries; opens the vault the first time. Throws when it can't be opened. */
  private load(): VaultEntry[] {
    if (this.entries) return this.entries;
    if (!this.exists) {
      this.entries = [];
      return this.entries;
    }
    try {
      const sealed = JSON.parse(readFileSync(this.file, "utf8")) as Sealed;
      if (sealed.v !== 1) throw new Error("This vault was written by a newer Rig");
      const key = this.store(sealed.backend).load();
      if (!key)
        throw new Error(`The vault's key is missing from ${this.backendName(sealed.backend)}`);
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
      d.setAAD(AAD);
      d.setAuthTag(Buffer.from(sealed.tag, "base64"));
      const plain = Buffer.concat([d.update(Buffer.from(sealed.data, "base64")), d.final()]);
      const parsed = JSON.parse(plain.toString("utf8")) as { entries?: VaultEntry[] };
      this.key = key;
      this.usedBackend = sealed.backend;
      this.error = null;
      this.entries = Array.isArray(parsed.entries) ? parsed.entries : [];
      return this.entries;
    } catch (err) {
      this.error = `Rig couldn't open its secrets vault: ${(err as Error).message}`;
      throw new Error(this.error);
    }
  }

  private backendName(b: VaultBackend) {
    return b === "keychain" ? "the Keychain" : b === "dpapi" ? "Windows" : "Rig's data folder";
  }

  /** The key for writing: the one the vault was opened with, or a new one for a new vault. */
  private writeKey(): { key: Buffer; backend: VaultBackend } {
    if (this.key && this.usedBackend) return { key: this.key, backend: this.usedBackend };
    const preferred = this.opts.backend ?? defaultBackend();
    const tried = preferred === "file" ? ["file" as const] : [preferred, "file" as const];
    let lastErr: unknown = null;
    for (const backend of tried) {
      try {
        const s = this.store(backend);
        // A key left from before (the vault file was deleted): use it again.
        let key = s.load();
        if (!key) {
          key = randomBytes(32);
          s.save(key);
        }
        this.key = key;
        this.usedBackend = backend;
        if (backend !== preferred)
          console.warn(
            `[rig] secrets vault: ${this.backendName(preferred)} isn't available, keeping the key in Rig's data folder instead`,
          );
        return { key, backend };
      } catch (err) {
        lastErr = err;
      }
    }
    throw new Error(`Rig couldn't create its secrets vault: ${(lastErr as Error)?.message}`);
  }

  private persist() {
    const entries = this.load();
    const { key, backend } = this.writeKey();
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", key, iv);
    c.setAAD(AAD);
    const data = Buffer.concat([c.update(JSON.stringify({ entries }), "utf8"), c.final()]);
    const sealed: Sealed = {
      v: 1,
      backend,
      iv: iv.toString("base64"),
      tag: c.getAuthTag().toString("base64"),
      data: data.toString("base64"),
    };
    mkdirSync(this.dir, { recursive: true });
    writePrivate(this.file, JSON.stringify(sealed));
  }

  private changed() {
    this.version++;
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {}
    }
  }

  /** Called after every change (never with values). */
  onChange(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Where the key is kept, for Settings. */
  status(): { backend: VaultBackend | null; label: string; error: string | null } {
    try {
      this.load();
    } catch {}
    const backend =
      this.usedBackend ?? (this.exists ? null : (this.opts.backend ?? defaultBackend()));
    return {
      backend,
      label: backend ? BACKEND_LABELS[backend] : "Encrypted on this computer.",
      error: this.error,
    };
  }

  /** Every entry, with values. For this process only. */
  all(): VaultEntry[] {
    return [...this.load()];
  }

  /** Entries, or none when the vault can't be opened (masking and env must never throw). */
  safeAll(): VaultEntry[] {
    if (!this.exists) return [];
    try {
      return this.load();
    } catch {
      return [];
    }
  }

  info(): SecretInfo[] {
    return this.load().map(toInfo);
  }

  get(id: string): VaultEntry | undefined {
    return this.load().find((e) => e.id === id);
  }

  byName(name: string): VaultEntry | undefined {
    return this.load().find((e) => e.name === name);
  }

  /** `base`, or `base_2`, `base_3`… if another entry has it. */
  uniqueName(base: string, except?: string): string {
    const taken = new Set(this.load().flatMap((e) => (e.id === except ? [] : [e.name])));
    if (!taken.has(base)) return base;
    for (let i = 2; ; i++) {
      const suffix = `_${i}`;
      const n = `${base.slice(0, 64 - suffix.length)}${suffix}`;
      if (!taken.has(n)) return n;
    }
  }

  /**
   * Saves a secret. The same value already saved is reused (no copy); a name already taken by
   * another value gets a number (`NAME_2`), which the person can rename in Settings.
   */
  save(input: {
    name: string;
    service: string;
    value: string;
    note?: string;
    scope?: SecretScope;
    source: SecretSource;
  }): { entry: VaultEntry; reused: boolean } {
    const entries = this.load();
    if (!input.value) throw new Error("The secret is empty");
    const same = entries.find((e) => e.value === input.value);
    if (same) return { entry: same, reused: true };
    const name = normalizeName(input.name);
    const now = Date.now();
    const entry: VaultEntry = {
      id: randomUUID(),
      name: this.uniqueName(name),
      service: input.service.trim().slice(0, 60) || "Other",
      note: (input.note ?? "").trim().slice(0, 500),
      value: input.value,
      scope: input.scope ?? "all",
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      source: input.source,
    };
    entries.push(entry);
    this.persist();
    this.changed();
    return { entry, reused: false };
  }

  update(
    id: string,
    patch: Partial<Pick<VaultEntry, "name" | "service" | "note" | "value" | "scope">>,
  ): VaultEntry {
    const entries = this.load();
    const e = entries.find((x) => x.id === id);
    if (!e) throw new Error("That secret isn't in the vault anymore");
    if (patch.name !== undefined && patch.name !== e.name) {
      const name = normalizeName(patch.name);
      if (entries.some((x) => x.id !== id && x.name === name))
        throw new Error(`Another secret is already called ${name}`);
      e.name = name;
    }
    if (patch.service !== undefined) e.service = patch.service.trim().slice(0, 60) || "Other";
    if (patch.note !== undefined) e.note = patch.note.trim().slice(0, 500);
    if (patch.value !== undefined) {
      if (!patch.value) throw new Error("The secret is empty");
      e.value = patch.value;
    }
    if (patch.scope !== undefined) e.scope = patch.scope;
    e.updatedAt = Date.now();
    this.persist();
    this.changed();
    return e;
  }

  delete(id: string): boolean {
    const entries = this.load();
    const i = entries.findIndex((e) => e.id === id);
    if (i < 0) return false;
    entries.splice(i, 1);
    this.persist();
    this.changed();
    return true;
  }

  /** Entries an agent working in `projectId` may use (null: no Rig project, "all" ones only). */
  inScope(projectId: string | null): VaultEntry[] {
    return this.safeAll().filter(
      (e) => e.scope === "all" || (projectId !== null && e.scope.includes(projectId)),
    );
  }

  /** Marks entries as used now. Written at most every 30 s: it's only shown, never relied on. */
  touch(ids: string[]) {
    if (!ids.length) return;
    const now = Date.now();
    let any = false;
    for (const e of this.safeAll())
      if (ids.includes(e.id) && (e.lastUsedAt ?? 0) < now - 60_000) {
        e.lastUsedAt = now;
        any = true;
      }
    if (!any || this.touchTimer) return;
    this.touchTimer = setTimeout(() => {
      this.touchTimer = null;
      try {
        this.persist();
      } catch {}
    }, 30_000);
    this.touchTimer.unref?.();
  }

  /** Writes a pending lastUsedAt now (on exit). */
  flush() {
    if (!this.touchTimer) return;
    clearTimeout(this.touchTimer);
    this.touchTimer = null;
    try {
      this.persist();
    } catch {}
  }

  /** Deletes the vault and its key (tests). */
  destroy() {
    const backend = this.usedBackend;
    rmSync(this.file, { force: true });
    if (backend) this.store(backend).remove();
    this.entries = null;
    this.key = null;
    this.usedBackend = null;
  }
}

export function normalizeName(raw: string): string {
  const name = raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^[^A-Z]+/, "")
    .replace(/_+$/, "")
    .slice(0, 64);
  if (!SECRET_NAME_RE.test(name))
    throw new Error(
      "A secret's name is letters, digits and underscores, starting with a letter (like CLOUDFLARE_API_TOKEN)",
    );
  return name;
}

export function toInfo(e: VaultEntry): SecretInfo {
  return {
    id: e.id,
    name: e.name,
    service: e.service,
    note: e.note,
    scope: e.scope,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
    lastUsedAt: e.lastUsedAt,
    source: e.source,
    length: e.value.length,
  };
}

// ── The vault this server uses ─────────────────────────────────────────────────────────────

let current: Vault | null = null;
let resolveProject: (cwd: string) => string | null = () => null;

/** Opens the vault in `dir` for this server (index.ts, tests). Nothing is read until needed. */
export function initVault(dir: string, opts: VaultOptions = {}): Vault {
  current?.flush();
  current = new Vault(dir, opts);
  return current;
}

/** Test helper: forget the vault. */
export function closeVault() {
  current?.flush();
  current = null;
}

export function vault(): Vault | null {
  return current;
}

/** How a folder an agent works in maps to a Rig project (set by the orchestrator). */
export function setVaultProjectResolver(fn: (cwd: string) => string | null) {
  resolveProject = fn;
}

export function projectForCwd(cwd: string | undefined): string | null {
  if (!cwd) return null;
  try {
    return resolveProject(cwd);
  } catch {
    return null;
  }
}

/**
 * The variables an agent started in `cwd` gets: the saved secrets for that folder's project and
 * for all projects, except the ones agents sign in with (heldFromEnv).
 */
export function vaultEnv(cwd: string | undefined, env: NodeJS.ProcessEnv = process.env) {
  const out: Record<string, string> = {};
  if (!current?.exists) return out;
  for (const e of current.inScope(projectForCwd(cwd)))
    if (!heldFromEnv(e.name, env)) out[e.name] = e.value;
  return out;
}

/** Changes when what an agent in `cwd` would get changes (to restart long-lived agents). */
export function vaultFingerprint(cwd: string | undefined): string {
  if (!current?.exists) return "";
  const env = vaultEnv(cwd);
  const h = createHash("sha256");
  for (const k of Object.keys(env).sort()) h.update(`${k}\0${env[k]}\0`);
  return h.digest("base64url");
}

/** Every saved value worth masking (long enough not to hit normal text, and secret by name). */
export function vaultValues(): string[] {
  if (!current?.exists) return [];
  const out: string[] = [];
  for (const e of current.safeAll()) {
    if (PLAIN_NAME.test(e.name)) continue;
    const v = e.value.trim();
    if (v.length >= 8) out.push(v);
    // A service account's JSON: its private key alone, as it shows up in files and output.
    if (v.startsWith("{"))
      try {
        const j = JSON.parse(v) as Record<string, unknown>;
        for (const k of ["private_key", "client_secret", "refresh_token"])
          if (typeof j[k] === "string" && (j[k] as string).length >= 16) out.push(j[k] as string);
      } catch {}
  }
  return out;
}

export function vaultVersion(): number {
  return current?.version ?? 0;
}
