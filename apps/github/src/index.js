/**
 * Rig's GitHub App token service. The rig-code app's private key can't ship in a desktop app, so
 * it lives here, and Rig asks for a token when it needs to act as rig-code[bot].
 *
 * POST /token {repo: "owner/name"} with `Authorization: Bearer <user token>`
 *   The user token comes from signing in to the rig-code app (device flow), so it only reaches
 *   repos the app is installed on. The caller must be able to push to the repo. Answers with an
 *   installation token limited to that one repo and to TOKEN_PERMISSIONS (it expires within an
 *   hour), or
 *   {error: "not-installed", installUrl} when the app isn't installed there.
 * POST /refresh {refresh_token}
 *   Renews an expired user token; needs the app's client secret, which only this service has.
 *
 * Nothing is stored or logged. Tokens pass through and are forgotten.
 */
const API = "https://api.github.com";
const UA = "rig-github";
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

/**
 * What a token may do, whatever else the app can. Rig uses it for `rig-gh` (agents opening and
 * reviewing pull requests, commenting on issues and PRs, reading checks and runs) and to open
 * PRs from the app. Contents write matches the push access the caller must already have (merging
 * a PR needs it). Never administration, secrets, workflows and the like, which a person with push
 * access usually can't touch.
 */
const TOKEN_PERMISSIONS = {
  metadata: "read",
  contents: "write",
  pull_requests: "write",
  issues: "write",
  checks: "read",
  statuses: "read",
  actions: "read",
};
const LEVEL = { read: 1, write: 2, admin: 3 };

/** TOKEN_PERMISSIONS cut down to what this installation granted (asking for more fails). */
function tokenPermissions(granted = {}) {
  const out = {};
  for (const [name, want] of Object.entries(TOKEN_PERMISSIONS)) {
    const has = LEVEL[granted[name]] ?? 0;
    if (has) out[name] = has >= LEVEL[want] ? want : granted[name];
  }
  return out;
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response("Rig GitHub\n");
    if (request.method !== "POST") return json({ error: "not-found" }, 404);
    // Requests per address per minute, so one script can't use up the free plan's daily requests.
    const ip = request.headers.get("cf-connecting-ip") ?? "";
    if (env.TOKEN_LIMIT && !(await env.TOKEN_LIMIT.limit({ key: ip })).success)
      return json({ error: "rate-limited" }, 429);
    try {
      if (url.pathname === "/token") return await token(request, env);
      if (url.pathname === "/refresh") return await refresh(request, env);
    } catch (err) {
      return json({ error: "failed", message: String(err?.message ?? err).slice(0, 200) }, 502);
    }
    return json({ error: "not-found" }, 404);
  },
};

async function gh(path, auth, init = {}) {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": UA,
      authorization: auth,
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
  });
}

async function token(request, env) {
  const user = /^Bearer (\S{20,400})$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (!user) return json({ error: "unauthorized" }, 401);
  const { repo } = await request.json().catch(() => ({}));
  if (typeof repo !== "string" || !REPO.test(repo)) return json({ error: "bad-repo" }, 400);
  const installUrl = `https://github.com/apps/rig-code/installations/new`;

  // Installed there? (Asked as the app, so a public repo without the app says so plainly.)
  const app = `Bearer ${await appJwt(env)}`;
  const inst = await gh(`/repos/${repo}/installation`, app);
  if (inst.status === 404) return json({ error: "not-installed", installUrl });
  if (!inst.ok) return json({ error: "failed", message: `GitHub said ${inst.status}` }, 502);
  const { id, permissions } = await inst.json();

  // And may the signed-in person push there? Seen through the app, with their own token.
  const seen = await gh(`/repos/${repo}`, `Bearer ${user}`);
  if (seen.status === 401) return json({ error: "unauthorized" }, 401);
  if (!seen.ok) return json({ error: "no-access" }, 403);
  const info = await seen.json();
  if (!info.permissions?.push) return json({ error: "no-access" }, 403);

  // Without any permissions listed GitHub would grant all of them, so never send an empty list.
  const scoped = tokenPermissions(permissions);
  if (!scoped.metadata)
    return json({ error: "failed", message: "unexpected app permissions" }, 502);
  const made = await gh(`/app/installations/${id}/access_tokens`, app, {
    method: "POST",
    body: JSON.stringify({ repository_ids: [info.id], permissions: scoped }),
  });
  if (!made.ok) return json({ error: "failed", message: `GitHub said ${made.status}` }, 502);
  const t = await made.json();
  return json({ token: t.token, expiresAt: t.expires_at });
}

async function refresh(request, env) {
  const { refresh_token } = await request.json().catch(() => ({}));
  if (typeof refresh_token !== "string" || refresh_token.length > 400)
    return json({ error: "bad-request" }, 400);
  const r = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({
      client_id: env.CLIENT_ID,
      client_secret: env.CLIENT_SECRET,
      grant_type: "refresh_token",
      refresh_token,
    }),
  });
  const body = await r.json();
  if (body.error) return json({ error: body.error }, 401);
  return json(body);
}

const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

let key;
async function appJwt(env) {
  if (!key) {
    const der = Uint8Array.from(atob(env.PRIVATE_KEY.replace(/-----[^-]+-----|\s/g, "")), (c) =>
      c.charCodeAt(0),
    );
    key = await crypto.subtle.importKey(
      "pkcs8",
      der,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const enc = (o) => b64url(new TextEncoder().encode(JSON.stringify(o)));
  const head = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iat: now - 60, exp: now + 540, iss: env.APP_ID })}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head));
  return `${head}.${b64url(sig)}`;
}
