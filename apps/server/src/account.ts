import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";

/** Linked Rig account (Clerk). Stored locally — identity for same-account mobile connect. */
export type RigAccount = {
  userId: string;
  email: string | null;
  name: string | null;
  imageUrl: string | null;
  /** "oauth_google" | "oauth_github" | other Clerk strategy. */
  provider: string | null;
  updatedAt: number;
};

export type AccountStatus = {
  /** Clerk is configured on this server (secret key present). */
  clerkConfigured: boolean;
  account: RigAccount | null;
};

const accountPath = () => join(dataDir(), "account.json");

export function loadAccount(): RigAccount | null {
  try {
    if (!existsSync(accountPath())) return null;
    const raw = JSON.parse(readFileSync(accountPath(), "utf8")) as Partial<RigAccount>;
    if (typeof raw.userId !== "string" || !raw.userId) return null;
    return {
      userId: raw.userId,
      email: typeof raw.email === "string" ? raw.email : null,
      name: typeof raw.name === "string" ? raw.name : null,
      imageUrl: typeof raw.imageUrl === "string" ? raw.imageUrl : null,
      provider: typeof raw.provider === "string" ? raw.provider : null,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveAccount(account: RigAccount) {
  writeFileSync(accountPath(), `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
  // Holds secrets: only this user may read it (also fixes files written before this).
  try {
    chmodSync(accountPath(), 0o600);
  } catch {}
}

export function clearAccount() {
  try {
    if (existsSync(accountPath())) unlinkSync(accountPath());
  } catch {}
}

export function clerkConfigured(): boolean {
  return Boolean(process.env.CLERK_SECRET_KEY?.trim());
}

export function accountStatus(): AccountStatus {
  return {
    clerkConfigured: clerkConfigured(),
    account: loadAccount(),
  };
}

export function linkAccount(input: {
  userId: string;
  email?: string | null;
  name?: string | null;
  imageUrl?: string | null;
  provider?: string | null;
}): RigAccount {
  const account: RigAccount = {
    userId: input.userId.trim(),
    email: input.email?.trim() || null,
    name: input.name?.trim() || null,
    imageUrl: input.imageUrl?.trim() || null,
    provider: input.provider?.trim() || null,
    updatedAt: Date.now(),
  };
  if (!account.userId) throw new Error("Missing user id");
  saveAccount(account);
  return account;
}
