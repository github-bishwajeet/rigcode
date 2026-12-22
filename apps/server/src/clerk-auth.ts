import {
  createPublicKey,
  verify as cryptoVerify,
  type JsonWebKey,
  type KeyObject,
} from "node:crypto";
import { createClerkClient } from "@clerk/backend";
import type { AccountDevice, AccountSessionsResult } from "@rigcode/contracts";
import { clearAccount, linkAccount, loadAccount } from "./account.js";

function clerkClient() {
  const secretKey = process.env.CLERK_SECRET_KEY?.trim();
  if (!secretKey) throw new Error("Clerk isn’t configured on this Mac");
  return createClerkClient({ secretKey });
}

function clerkApiMessage(err: unknown, fallback: string) {
  if (!err || typeof err !== "object") return fallback;
  const e = err as {
    message?: string;
    errors?: Array<{ longMessage?: string; long_message?: string; message?: string }>;
  };
  return (
    e.errors?.[0]?.longMessage ||
    e.errors?.[0]?.long_message ||
    e.errors?.[0]?.message ||
    e.message ||
    fallback
  );
}

/**
 * Rig's Clerk instance. Session JWTs are checked against its public signing key, so this works on
 * every computer: no Clerk secret key is needed (or shipped) to know who a phone is signed in as.
 */
const CLERK_ISSUER = "https://clerk.jeetstack.com";
const CLERK_KEYS: JsonWebKey[] = [
  {
    kty: "RSA",
    kid: "ins_3NQ6xetSEOUD5mUdnPFr0w1FiOO",
    alg: "RS256",
    n: "vjIUVRCX5ZnpKTs2T_JYPlOzMEKTu__nS53KX_Zic7ZZsUNFBKNYiJP8tLvklrAqIVIxM9BAQeUaa-qwEwkgdStg_3j79syN8aVdxl0XxaeCu2eonfg6ifDEaTMv-11ok2pd5rCwsteNJ3GyTzPfGURdqR3aTKDkxyPa9SCheTS-z6k4A8gVNkYFZW5UtD_sbrEfz2JgrHMxWZWYkVqw3Utyk7FqEmlXfDihdsOv40BrvaKI55jhyYO13cV6uuwYEYkgcxF3ZA8ND4JnQ8MxfNvv4n3Zl2AMLE0L8terOQOT6GTQYDj4caUKTSyC11hUMn-RX7NYv1C6ys_-_489l2hob8QHhyun5cmAmPqvNJoB34JOha-h3E_PYZgOdJeBHOYxSslnfuG0RxZ2VavrWXcA17mQKDe0wnyuXF41LA6PsPJggyY8KxWLHdGZjNV1rj9Fn252Y1B9cbletKye64ml9D64RtZb2zSyUyx_EqkWnmB_uS7TLx5e83Gv3Isp",
    e: "AQAB",
    use: "sig",
  },
];
let fetchedKeys: { at: number; keys: JsonWebKey[] } | null = null;

async function clerkKey(kid: string): Promise<KeyObject | null> {
  const find = (keys: JsonWebKey[]) => keys.find((k) => k.kid === kid);
  let jwk = find(CLERK_KEYS) ?? (fetchedKeys ? find(fetchedKeys.keys) : undefined);
  // A key Rig doesn't know yet (Clerk rotated it): look it up, at most every 10 minutes.
  if (!jwk && (!fetchedKeys || Date.now() - fetchedKeys.at > 10 * 60_000)) {
    try {
      const r = await fetch(`${CLERK_ISSUER}/.well-known/jwks.json`, {
        signal: AbortSignal.timeout(5000),
      });
      const body = (await r.json()) as { keys?: JsonWebKey[] };
      fetchedKeys = { at: Date.now(), keys: body.keys ?? [] };
      jwk = find(fetchedKeys.keys);
    } catch {
      fetchedKeys = { at: Date.now(), keys: [] };
    }
  }
  return jwk ? createPublicKey({ key: jwk, format: "jwk" }) : null;
}

/** Verifies a Clerk session JWT (signature, issuer, expiry) and returns user id + session id. */
export async function verifyClerkJwtClaims(
  token: string,
): Promise<{ userId: string; sessionId: string | null } | null> {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  try {
    const [h, p, sig] = parts as [string, string, string];
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as {
      alg?: string;
      kid?: string;
    };
    if (header.alg !== "RS256" || !header.kid) return null;
    const key = await clerkKey(header.kid);
    if (!key) return null;
    const ok = cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${h}.${p}`),
      key,
      Buffer.from(sig, "base64url"),
    );
    if (!ok) return null;
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as Record<string, unknown>;
    const now = Date.now() / 1000;
    const skew = 10;
    if (claims.iss !== CLERK_ISSUER) return null;
    if (typeof claims.exp !== "number" || claims.exp + skew < now) return null;
    if (typeof claims.nbf === "number" && claims.nbf - skew > now) return null;
    const userId = typeof claims.sub === "string" && claims.sub ? claims.sub : null;
    if (!userId) return null;
    return { userId, sessionId: typeof claims.sid === "string" ? claims.sid : null };
  } catch {
    return null;
  }
}

/** Verifies a Clerk session JWT and returns the user id (`sub`). */
export async function verifyClerkJwt(token: string): Promise<string | null> {
  const claims = await verifyClerkJwtClaims(token);
  return claims?.userId ?? null;
}

/**
 * The linked Clerk user, for changing the account (password, profile, devices, delete). Needs a
 * fresh, verified JWT for that same user: a connection alone isn't enough, since anything that
 * reaches Rig (a local agent, a phone) could otherwise take over the account.
 */
async function requireLinkedClerkUser(clerkJwt?: string | null) {
  const account = loadAccount();
  if (!account) throw new Error("No Rig account linked on this Mac");
  const claims = clerkJwt?.trim() ? await verifyClerkJwtClaims(clerkJwt) : null;
  if (!claims || claims.userId !== account.userId)
    throw new Error("Sign in again to change your account, then retry");
  return { account, userId: claims.userId, sessionId: claims.sessionId, clerk: clerkClient() };
}

/**
 * True when the JWT belongs to the account linked on this Mac.
 * Used for LAN mobile access without the pairing code.
 */
export async function clerkJwtMatchesLinkedAccount(token: string): Promise<boolean> {
  const account = loadAccount();
  if (!account) return false;
  const sub = await verifyClerkJwt(token);
  return !!sub && sub === account.userId;
}

/** Optional: fetch public profile fields after link (best-effort). */
export async function fetchClerkUser(userId: string): Promise<{
  email: string | null;
  name: string | null;
  imageUrl: string | null;
} | null> {
  try {
    const clerk = clerkClient();
    const user = await clerk.users.getUser(userId);
    const email =
      user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ??
      user.emailAddresses[0]?.emailAddress ??
      null;
    const name =
      [user.firstName, user.lastName].filter(Boolean).join(" ").trim() || user.username || null;
    return { email, name, imageUrl: user.imageUrl ?? null };
  } catch {
    return null;
  }
}

/** Active devices for the linked Clerk user (Backend API — avoids FAPI 403s). */
export async function listAccountSessions(
  clerkJwt?: string | null,
): Promise<AccountSessionsResult> {
  const { clerk, userId, sessionId } = await requireLinkedClerkUser(clerkJwt);
  try {
    const [user, listed] = await Promise.all([
      clerk.users.getUser(userId),
      clerk.sessions.getSessionList({ userId, status: "active" }),
    ]);
    const sessions: AccountDevice[] = listed.data.map((s) => {
      const a = s.latestActivity;
      return {
        id: s.id,
        current: sessionId ? s.id === sessionId : false,
        lastActiveAt: s.lastActiveAt,
        browserName: a?.browserName ?? null,
        browserVersion: a?.browserVersion ?? null,
        deviceType: a?.deviceType ?? null,
        isMobile: Boolean(a?.isMobile),
        ipAddress: a?.ipAddress ?? null,
        city: a?.city ?? null,
        country: a?.country ?? null,
      };
    });
    return {
      sessions,
      passwordEnabled: Boolean(user.passwordEnabled),
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
    };
  } catch (err) {
    throw new Error(clerkApiMessage(err, "Couldn't load devices"));
  }
}

export async function revokeAccountSession(clerkJwt: string | null | undefined, sessionId: string) {
  const { clerk, userId, sessionId: currentId } = await requireLinkedClerkUser(clerkJwt);
  if (currentId && sessionId === currentId) {
    throw new Error("Can't revoke this Mac’s session — use Sign out instead");
  }
  try {
    const session = await clerk.sessions.getSession(sessionId);
    if (session.userId !== userId) throw new Error("Session doesn’t belong to this account");
    await clerk.sessions.revokeSession(sessionId);
  } catch (err) {
    throw new Error(clerkApiMessage(err, "Couldn't revoke device"));
  }
  return listAccountSessions(clerkJwt);
}

export async function updateAccountProfile(
  clerkJwt: string | null | undefined,
  firstName: string,
  lastName: string,
) {
  const { clerk, userId, account } = await requireLinkedClerkUser(clerkJwt);
  try {
    const user = await clerk.users.updateUser(userId, {
      firstName: firstName.trim(),
      lastName: lastName.trim(),
    });
    const email =
      user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ??
      user.emailAddresses[0]?.emailAddress ??
      account.email;
    const name =
      [user.firstName, user.lastName].filter(Boolean).join(" ").trim() ||
      user.username ||
      account.name;
    linkAccount({
      userId,
      email,
      name,
      imageUrl: user.imageUrl ?? account.imageUrl,
      provider: account.provider,
    });
    return {
      firstName: user.firstName ?? null,
      lastName: user.lastName ?? null,
      name,
    };
  } catch (err) {
    throw new Error(clerkApiMessage(err, "Couldn't update profile"));
  }
}

export async function setAccountPassword(
  clerkJwt: string | null | undefined,
  password: string,
  signOutOfOtherSessions?: boolean,
) {
  const { clerk, userId } = await requireLinkedClerkUser(clerkJwt);
  try {
    await clerk.users.updateUser(userId, {
      password,
      signOutOfOtherSessions: Boolean(signOutOfOtherSessions),
    });
  } catch (err) {
    throw new Error(clerkApiMessage(err, "Couldn't save password"));
  }
  return { passwordEnabled: true };
}

export async function deleteClerkAccount(clerkJwt?: string | null) {
  const { clerk, userId } = await requireLinkedClerkUser(clerkJwt);
  try {
    await clerk.users.deleteUser(userId);
  } catch (err) {
    throw new Error(clerkApiMessage(err, "Couldn't delete account"));
  }
  clearAccount();
  return { deleted: true as const };
}
