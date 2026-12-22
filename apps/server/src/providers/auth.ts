/**
 * Shared helpers for spotting expired or missing agent sign-in, so every provider can
 * rewrite the same failures into a clear fix, and the orchestrator can refresh status.
 */

/** True when an agent error looks like a missing, expired, or rejected login. */
export function isAuthFailure(message: string): boolean {
  return /not signed in|not logged in|login required|please log in|please login|login expired|login reached its time limit|authentication (failed|required|error)|unauthori[sz]ed|invalid.?token|expired.?token|token.?expired|session.?expired|missing bearer|expired.?access.?token|UnrecognizedClientException|InvalidSignatureException|\b401\b|\b403\b|api.?key.*(invalid|missing|expired)|invalid.?api.?key|run \/login|token has expired|bedrock.*(expired|unauthori)|credential.*(invalid|expired|missing)/i.test(
    message,
  );
}

/**
 * True when a JWT's `exp` is in the past. Null when the token isn't a JWT or has no exp
 * (caller should fall back to a live probe).
 */
export function jwtExpiredAt(token: string, nowMs = Date.now()): boolean | null {
  const parts = token.split(".");
  const payloadB64 = parts[1];
  if (parts.length < 2 || !payloadB64) return null;
  try {
    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp !== "number") return null;
    return payload.exp * 1000 <= nowMs;
  } catch {
    return null;
  }
}

/** Turns a raw auth failure into an actionable message. Leaves unrelated errors alone. */
export function rewriteAuthError(agent: string, fix: string | null, message: string): string {
  if (!isAuthFailure(message)) return message;
  const tip = fix
    ? `${agent} isn't signed in (or its login expired). Run \`${fix}\` in Terminal, then try again.`
    : `${agent} isn't signed in (or its login expired). Sign in again, then try again.`;
  // Don't nest the same tip if the provider already rewrote it.
  if (message.startsWith(tip) || message.startsWith(`${agent} is not signed in`)) return message;
  return `${tip}\n\n${message}`;
}

/** Compact fingerprint so a background refresh only broadcasts when status actually changed. */
export function providersFingerprint(
  list: {
    id: string;
    ready: boolean;
    signedIn: boolean | null;
    detail: string | null;
    fix: string | null;
  }[],
): string {
  return list
    .map((p) => `${p.id}:${p.ready ? 1 : 0}:${p.signedIn}:${p.detail ?? ""}:${p.fix ?? ""}`)
    .join("|");
}
