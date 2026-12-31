/**
 * rig.jeetstack.com: the static files in site/, plus one endpoint.
 *
 * POST /webhook receives GitHub Marketplace events for the rig-code listing. Rig is free, so
 * there's nothing to act on: it checks the signature against MARKETPLACE_WEBHOOK_SECRET and
 * answers 200. Without that secret set, every request is refused. Nothing is stored or logged.
 */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/webhook") return env.ASSETS.fetch(request);
    if (request.method !== "POST") return new Response("Method not allowed\n", { status: 405 });
    if (!env.MARKETPLACE_WEBHOOK_SECRET) return new Response("Not configured\n", { status: 503 });
    const body = await request.arrayBuffer();
    const sig = request.headers.get("x-hub-signature-256") ?? "";
    if (!(await validSignature(env.MARKETPLACE_WEBHOOK_SECRET, body, sig)))
      return new Response("Bad signature\n", { status: 401 });
    return new Response("ok\n", { status: 200, headers: { "cache-control": "no-store" } });
  },
};

async function validSignature(secret, body, header) {
  const m = /^sha256=([0-9a-f]{64})$/.exec(header);
  if (!m) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const sig = Uint8Array.from(m[1].match(/../g), (h) => Number.parseInt(h, 16));
  // crypto.subtle.verify compares in constant time.
  return crypto.subtle.verify("HMAC", key, sig, body);
}
