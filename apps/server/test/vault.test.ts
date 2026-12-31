import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import type { SecretsList, ServerMessage, Thread, ThreadEvent } from "@rigcode/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentKeyFor } from "../src/agent-key.js";
import { agentEnv, MASK, maskSecrets, maskText, resetSecretCache } from "../src/guard.js";
import { createHttpApp } from "../src/http.js";
import { Orchestrator } from "../src/orchestrator.js";
import { fakeProvider } from "../src/providers/fake.js";
import { ProviderRegistry } from "../src/providers/registry.js";
import { installRigSecret } from "../src/rig-secret.js";
import { detectSecrets, replaceSecrets } from "../src/secret-detect.js";
import { Store } from "../src/store.js";
import { closeVault, initVault, Vault, vaultEnv } from "../src/vault.js";

/** A deterministic fake key: `n` characters from `chars`. Never a real one. */
const fake = (n: number, chars = "aB3xY9kQ") =>
  Array.from({ length: n }, (_, i) => chars[(i * 7 + 3) % chars.length]).join("");

const CF = fake(40, "Zq8Lm2Tw");
const PH = `phc_${fake(43)}`;

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
  saved = { ...process.env };
  resetSecretCache();
});
afterEach(() => {
  closeVault();
  process.env = saved;
  resetSecretCache();
});

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

describe("vault storage", () => {
  it("round-trips through the file backend, encrypted, 0600, atomically", () => {
    const dir = tmp("rig-vault-");
    const v = new Vault(dir, { backend: "file" });
    expect(v.exists).toBe(false);
    const { entry } = v.save({
      name: "CLOUDFLARE_API_TOKEN",
      service: "Cloudflare",
      value: CF,
      source: "settings",
    });
    const raw = readFileSync(join(dir, "vault.enc"), "utf8");
    expect(raw).not.toContain(CF);
    expect(raw).not.toContain("CLOUDFLARE_API_TOKEN");
    expect(JSON.parse(raw)).toMatchObject({ v: 1, backend: "file" });
    if (process.platform !== "win32") {
      expect(statSync(join(dir, "vault.enc")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "vault.key")).mode & 0o777).toBe(0o600);
    }
    // No temp files left behind.
    expect(spawnSync("ls", [dir], { encoding: "utf8" }).stdout).not.toMatch(/\.tmp/);
    const again = new Vault(dir, { backend: "file" });
    expect(again.get(entry.id)?.value).toBe(CF);
    expect(again.status()).toMatchObject({ backend: "file", error: null });
    expect(again.info()[0]).not.toHaveProperty("value");
  });

  it("won't open (or overwrite) a vault whose file was changed", () => {
    const dir = tmp("rig-vault-");
    const v = new Vault(dir, { backend: "file" });
    v.save({ name: "SOME_TOKEN", service: "Other", value: CF, source: "settings" });
    const sealed = JSON.parse(readFileSync(join(dir, "vault.enc"), "utf8"));
    sealed.data = Buffer.from("tampered").toString("base64");
    writeFileSync(join(dir, "vault.enc"), JSON.stringify(sealed));
    const broken = new Vault(dir, { backend: "file" });
    expect(broken.status().error).toMatch(/couldn't open/);
    expect(() =>
      broken.save({ name: "OTHER_TOKEN", service: "Other", value: PH, source: "settings" }),
    ).toThrow();
    expect(JSON.parse(readFileSync(join(dir, "vault.enc"), "utf8")).data).toBe(sealed.data);
    expect(broken.safeAll()).toEqual([]);
  });

  it("reuses an entry for the same value and numbers a name already taken", () => {
    const v = new Vault(tmp("rig-vault-"), { backend: "file" });
    const a = v.save({ name: "VERCEL_TOKEN", service: "Vercel", value: CF, source: "chat" });
    const b = v.save({ name: "VERCEL_TOKEN", service: "Vercel", value: CF, source: "chat" });
    expect(b).toMatchObject({ reused: true, entry: { id: a.entry.id } });
    const c = v.save({ name: "VERCEL_TOKEN", service: "Vercel", value: PH, source: "chat" });
    expect(c.entry.name).toBe("VERCEL_TOKEN_2");
    expect(() => v.update(c.entry.id, { name: "VERCEL_TOKEN" })).toThrow(/already called/);
    expect(v.update(c.entry.id, { name: "vercel team token" }).name).toBe("VERCEL_TEAM_TOKEN");
    expect(v.delete(a.entry.id)).toBe(true);
    expect(v.info().map((e) => e.name)).toEqual(["VERCEL_TEAM_TOKEN"]);
  });

  it.runIf(process.platform === "darwin")(
    "keeps the key in the macOS Keychain (test-only service name)",
    () => {
      const service = `Rig vault test ${process.pid}-${Date.now()}`;
      const dir = tmp("rig-vault-");
      const v = new Vault(dir, { backend: "keychain", keychainService: service });
      try {
        const { entry } = v.save({
          name: "SENTRY_AUTH_TOKEN",
          service: "Sentry",
          value: CF,
          source: "chat",
        });
        expect(existsSync(join(dir, "vault.key"))).toBe(false);
        expect(JSON.parse(readFileSync(join(dir, "vault.enc"), "utf8")).backend).toBe("keychain");
        const again = new Vault(dir, { keychainService: service });
        expect(again.get(entry.id)?.value).toBe(CF);
        expect(again.status().label).toMatch(/Keychain/);
      } finally {
        v.destroy();
      }
      const gone = spawnSync("security", ["find-generic-password", "-s", service, "-a", "rig"]);
      expect(gone.status).toBe(44);
    },
  );
});

describe("finding secrets in a message", () => {
  const one = (text: string) => detectSecrets(text).map((f) => [f.name, f.service, f.value]);

  it.each([
    [`CLOUDFLARE_API_TOKEN=${CF}`, "CLOUDFLARE_API_TOKEN", "Cloudflare", CF],
    [`export CLOUDFLARE_API_TOKEN='${CF}'`, "CLOUDFLARE_API_TOKEN", "Cloudflare", CF],
    [`here's the cloudflare api token ${CF}`, "CLOUDFLARE_API_TOKEN", "Cloudflare", CF],
    [`my vercel token is ${fake(24)}`, "VERCEL_TOKEN", "Vercel", fake(24)],
    [`posthog key: ${PH}`, "POSTHOG_API_KEY", "PostHog", PH],
    [`phx_${fake(43)}`, "POSTHOG_PERSONAL_API_KEY", "PostHog", `phx_${fake(43)}`],
    [`sntrys_${fake(80)}`, "SENTRY_AUTH_TOKEN", "Sentry", `sntrys_${fake(80)}`],
    [`sntryu_${"ab12".repeat(16)}`, "SENTRY_AUTH_TOKEN", "Sentry", `sntryu_${"ab12".repeat(16)}`],
    [
      `dsn https://${"ab12".repeat(8)}@o123456.ingest.us.sentry.io/4507`,
      "SENTRY_DSN",
      "Sentry",
      `https://${"ab12".repeat(8)}@o123456.ingest.us.sentry.io/4507`,
    ],
    [`ghp_${fake(36)}`, "GITHUB_TOKEN", "GitHub", `ghp_${fake(36)}`],
    [`github_pat_${fake(60)}`, "GITHUB_TOKEN", "GitHub", `github_pat_${fake(60)}`],
    [`sk-ant-api03-${fake(80)}`, "ANTHROPIC_API_KEY", "Anthropic", `sk-ant-api03-${fake(80)}`],
    [`sk-proj-${fake(60)}`, "OPENAI_API_KEY", "OpenAI", `sk-proj-${fake(60)}`],
    [`sk_live_${fake(30)}`, "STRIPE_SECRET_KEY", "Stripe", `sk_live_${fake(30)}`],
    [`clerk: sk_live_${fake(40)}`, "CLERK_SECRET_KEY", "Clerk", `sk_live_${fake(40)}`],
    [`xoxb-1234-5678-${fake(24)}`, "SLACK_BOT_TOKEN", "Slack", `xoxb-1234-5678-${fake(24)}`],
    [`npm_${fake(36)}`, "NPM_TOKEN", "npm", `npm_${fake(36)}`],
    [`hf_${fake(34)}`, "HF_TOKEN", "Hugging Face", `hf_${fake(34)}`],
    [`sbp_${"ab12".repeat(10)}`, "SUPABASE_ACCESS_TOKEN", "Supabase", `sbp_${"ab12".repeat(10)}`],
    [`SK${"ab12".repeat(8)}`, "TWILIO_API_KEY", "Twilio", `SK${"ab12".repeat(8)}`],
    [`SG.${fake(22)}.${fake(43)}`, "SENDGRID_API_KEY", "SendGrid", `SG.${fake(22)}.${fake(43)}`],
    [`re_${fake(30)}`, "RESEND_API_KEY", "Resend", `re_${fake(30)}`],
    [`gsk_${fake(52)}`, "GROQ_API_KEY", "Groq", `gsk_${fake(52)}`],
    [`r8_${fake(37)}`, "REPLICATE_API_TOKEN", "Replicate", `r8_${fake(37)}`],
    [`lin_api_${fake(40)}`, "LINEAR_API_KEY", "Linear", `lin_api_${fake(40)}`],
    [`ntn_${fake(46)}`, "NOTION_TOKEN", "Notion", `ntn_${fake(46)}`],
    [`AIza${fake(35)}`, "GOOGLE_API_KEY", "Google Cloud", `AIza${fake(35)}`],
    [
      `dop_v1_${"ab12".repeat(16)}`,
      "DIGITALOCEAN_TOKEN",
      "DigitalOcean",
      `dop_v1_${"ab12".repeat(16)}`,
    ],
    [`dp.st.prd.${fake(40)}`, "DOPPLER_TOKEN", "Doppler", `dp.st.prd.${fake(40)}`],
    [`key-${"ab12".repeat(8)}`, "MAILGUN_API_KEY", "Mailgun", `key-${"ab12".repeat(8)}`],
    [`datadog api key: ${"ab12".repeat(8)}`, "DD_API_KEY", "Datadog", "ab12".repeat(8)],
    [`pscale_tkn_${fake(40)}`, "PLANETSCALE_TOKEN", "PlanetScale", `pscale_tkn_${fake(40)}`],
    [`napi_${"ab1c".repeat(16)}`, "NEON_API_KEY", "Neon", `napi_${"ab1c".repeat(16)}`],
    [
      `my railway token is 123e4567-e89b-12d3-a456-426614174000`,
      "RAILWAY_TOKEN",
      "Railway",
      "123e4567-e89b-12d3-a456-426614174000",
    ],
    [`fo1_${fake(43)}`, "FLY_API_TOKEN", "Fly.io", `fo1_${fake(43)}`],
    [`nfp_${fake(40)}`, "NETLIFY_AUTH_TOKEN", "Netlify", `nfp_${fake(40)}`],
    [`expo token: ${fake(40)}`, "EXPO_TOKEN", "Expo", fake(40)],
    [
      "DATABASE_URL=postgres://app:pa55word@db.example.com:5432/app",
      "DATABASE_URL",
      "Other",
      "postgres://app:pa55word@db.example.com:5432/app",
    ],
  ])("finds %s", (text, name, service, value) => {
    expect(one(text)).toEqual([[name, service, value]]);
  });

  it("finds AWS keys as a pair, with the region", () => {
    const id = `AKIA${"ABCD2345".repeat(2)}`;
    const secret = fake(40, "wJal7XUtnFEMI/K7MDENG+bPxRfiCY");
    expect(one(`aws key ${id} and secret ${secret}`)).toEqual([
      ["AWS_ACCESS_KEY_ID", "AWS", id],
      ["AWS_SECRET_ACCESS_KEY", "AWS", secret],
    ]);
    expect(
      one(`AWS_ACCESS_KEY_ID=${id}\nAWS_SECRET_ACCESS_KEY=${secret}\nAWS_REGION=us-east-1`).map(
        (f) => f[0],
      ),
    ).toEqual(["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"]);
  });

  it("keeps a service account's JSON whole", () => {
    const json = JSON.stringify({
      type: "service_account",
      project_id: "demo",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----\n",
      client_email: "ci@demo.iam.gserviceaccount.com",
    });
    expect(detectSecrets(`gcp creds:\n${json}`)).toMatchObject([
      { name: "GOOGLE_APPLICATION_CREDENTIALS_JSON", service: "Google Cloud", value: json },
    ]);
    expect(detectSecrets(`play store upload key:\n${json}`)[0]).toMatchObject({
      name: "GOOGLE_PLAY_SERVICE_ACCOUNT_JSON",
      service: "Google Play",
    });
  });

  it.each([
    "commit 3f786850e387550fdab836ed7e6dc881de23001b fixes it",
    "request id 123e4567-e89b-12d3-a456-426614174000 failed",
    'const img = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="',
    "sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU= is the integrity hash",
    "The token is stored in wrangler.toml, please read the cloudflare docs about api token permissions.",
    "Please set up the Cloudflare token for the worker and deploy it to production.",
    "NEXTAUTH_URL=http://localhost:3000",
    "API_KEY=your-api-key-here",
    "OPENAI_API_KEY=$OPENAI_API_KEY",
    "Use the GITHUB_TOKEN secret in the workflow and the SENTRY_AUTH_TOKEN_2024 variable.",
    "cloudflare account id: 0123456789abcdef0123456789abcdef",
    "the build is at /Users/me/projects/app/dist/assets/index-4f9a8b7c6d5e.js",
  ])("leaves %s alone", (text) => {
    expect(detectSecrets(text)).toEqual([]);
  });

  it("replaces every copy of a value with its name", () => {
    expect(replaceSecrets(`a ${CF} b ${CF}`, [{ value: CF, name: "CF_TOKEN" }])).toBe(
      "a $CF_TOKEN b $CF_TOKEN",
    );
  });
});

/** An orchestrator with two projects, the fake agent and a file-backed vault. */
async function setup() {
  const root = tmp("rig-vault-orch-");
  process.env.RIG_DATA_DIR = join(root, "data");
  mkdirSync(process.env.RIG_DATA_DIR, { recursive: true });
  const v = initVault(process.env.RIG_DATA_DIR, { backend: "file" });
  const store = new Store(join(root, "t.db"));
  const sent: ServerMessage[] = [];
  const orch = new Orchestrator(store, new ProviderRegistry({ claude: fakeProvider }, []), (m) =>
    sent.push(m),
  );
  const dirA = join(root, "a");
  const dirB = join(root, "b");
  mkdirSync(dirA);
  mkdirSync(dirB);
  const a = (await orch.handle({ type: "project.add", path: dirA })) as {
    id: string;
    path: string;
  };
  const b = (await orch.handle({ type: "project.add", path: dirB })) as {
    id: string;
    path: string;
  };
  return { root, v, store, sent, orch, a, b };
}

const waitIdle = async (orch: Orchestrator, id: string) => {
  for (let i = 0; i < 400 && orch.isRunning(id); i++) await new Promise((r) => setTimeout(r, 5));
};

describe("secrets from chat", () => {
  it("saves keys from a message and keeps only $NAME in the thread and the prompt", async () => {
    const o = await setup();
    const t = (await o.orch.handle({ type: "thread.create", projectId: o.a.id })) as Thread;
    const text = `deploy it. CLOUDFLARE_API_TOKEN=${CF}\nand the posthog key: ${PH}`;
    await o.orch.handle({ type: "turn.send", threadId: t.id, text });
    await waitIdle(o.orch, t.id);
    const events = o.store.eventsAfter(t.id, 0);
    const all = JSON.stringify(events);
    expect(all).not.toContain(CF);
    expect(all).not.toContain(PH);
    expect(JSON.stringify(o.sent)).not.toContain(CF);
    const user = events.find((e) => e.type === "user.message") as Extract<
      ThreadEvent,
      { type: "user.message" }
    >;
    expect(user.text).toBe(
      "deploy it. CLOUDFLARE_API_TOKEN=$CLOUDFLARE_API_TOKEN\nand the posthog key: $POSTHOG_API_KEY",
    );
    expect(user.secrets?.map((s) => s.name)).toEqual(["CLOUDFLARE_API_TOKEN", "POSTHOG_API_KEY"]);
    const notice = events.find((e) => e.type === "notice" && e.secrets?.length);
    expect(notice).toMatchObject({ text: expect.stringMatching(/^Saved CLOUDFLARE_API_TOKEN/) });
    // The fake agent echoes what it was sent: references and the vault note, no key.
    const reply = events.find((e) => e.type === "assistant.text") as { text: string };
    expect(reply.text).toContain("$CLOUDFLARE_API_TOKEN");
    expect(reply.text).toContain("Rig saved CLOUDFLARE_API_TOKEN (Cloudflare)");
    expect(o.v.byName("CLOUDFLARE_API_TOKEN")).toMatchObject({
      value: CF,
      source: "chat",
      scope: "all",
    });
    expect(o.sent.some((m) => m.type === "secrets.changed")).toBe(true);

    // The same key again is the same secret.
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: `again ${PH}` });
    await waitIdle(o.orch, t.id);
    expect(o.v.info()).toHaveLength(2);
  });

  it("lists without values and reveals only to this computer's window", async () => {
    const o = await setup();
    const { entry } = o.v.save({
      name: "SENTRY_AUTH_TOKEN",
      service: "Sentry",
      value: CF,
      source: "chat",
    });
    const list = (await o.orch.handle(
      { type: "secrets.list" },
      { local: false, via: "relay" },
    )) as SecretsList;
    expect(JSON.stringify(list)).not.toContain(CF);
    expect(list).toMatchObject({ canReveal: false, backend: "file" });
    await expect(
      o.orch.handle({ type: "secrets.reveal", id: entry.id }, { local: false, via: "lan" }),
    ).rejects.toThrow(/only be shown on the computer/);
    expect(
      await o.orch.handle({ type: "secrets.reveal", id: entry.id }, { local: true, via: "local" }),
    ).toEqual({
      value: CF,
    });
    // Phones can still rename, rescope and delete.
    await o.orch.handle(
      { type: "secrets.update", id: entry.id, name: "SENTRY_TOKEN", scope: [o.b.id] },
      { local: false, via: "relay" },
    );
    expect(o.v.get(entry.id)).toMatchObject({ name: "SENTRY_TOKEN", scope: [o.b.id] });
    await expect(
      o.orch.handle({ type: "secrets.update", id: entry.id, scope: ["nope"] }),
    ).rejects.toThrow();
    await o.orch.handle({ type: "secrets.delete", id: entry.id }, { local: false, via: "relay" });
    expect(o.v.info()).toEqual([]);
  });

  it("gives agents the secrets in scope, never Rig itself, and masks them in output", async () => {
    const o = await setup();
    o.v.save({ name: "ALL_TOKEN", service: "Other", value: `all_${CF}`, source: "settings" });
    o.v.save({
      name: "A_TOKEN",
      service: "Other",
      value: `a_${CF}`,
      scope: [o.a.id],
      source: "settings",
    });
    o.v.save({
      name: "ANTHROPIC_API_KEY",
      service: "Anthropic",
      value: `sk-ant-api03-${fake(80)}`,
      source: "chat",
    });
    const inA = agentEnv(process.env, {}, o.a.path);
    const inB = agentEnv(process.env, {}, o.b.path);
    expect(inA.ALL_TOKEN).toBe(`all_${CF}`);
    expect(inA.A_TOKEN).toBe(`a_${CF}`);
    expect(inB.ALL_TOKEN).toBe(`all_${CF}`);
    expect(inB.A_TOKEN).toBeUndefined();
    // It would change how the agent signs in.
    expect(inA.ANTHROPIC_API_KEY).toBe(saved.ANTHROPIC_API_KEY);
    expect(vaultEnv(join(o.root, "elsewhere"))).toEqual({ ALL_TOKEN: `all_${CF}` });
    expect(process.env.ALL_TOKEN).toBeUndefined();

    expect(maskText(`token is a_${CF} ok`)).toBe(`token is ${MASK} ok`);
    expect(maskText("echo $A_TOKEN")).toBe("echo $A_TOKEN");
    expect(maskSecrets({ out: [`all_${CF}`] })).toEqual({ out: [MASK] });
    o.v.save({ name: "NEW_TOKEN", service: "Other", value: `new_${CF}`, source: "settings" });
    expect(maskText(`new_${CF}`)).toBe(MASK);

    // The fake agent reports the environment it would start with.
    const t = (await o.orch.handle({ type: "thread.create", projectId: o.b.id })) as Thread;
    await o.orch.handle({ type: "turn.send", threadId: t.id, text: "secretenv" });
    await waitIdle(o.orch, t.id);
    const reply = o.store.eventsAfter(t.id, 0).find((e) => e.type === "assistant.text") as {
      text: string;
    };
    expect(reply.text).toContain(`ALL_TOKEN (${`all_${CF}`.length} characters)`);
    expect(reply.text).not.toContain("A_TOKEN (");
  });
});

describe("rig-secret route", () => {
  async function serve() {
    const o = await setup();
    const { app } = createHttpApp({
      store: o.store,
      getOrchestrator: () => o.orch,
      info: { version: "test", pid: process.pid, dataDir: "", warnings: [] },
      serveWeb: false,
    });
    const server = createAdaptorServer({ fetch: app.fetch });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as AddressInfo).port;
    const call = (key: string, form: Record<string, string>) =>
      fetch(`http://127.0.0.1:${port}/__rig/secrets`, {
        method: "POST",
        headers: { "x-rig-agent-key": key },
        body: new URLSearchParams(form),
      }).then(async (r) => ({ status: r.status, body: await r.text() }));
    return { ...o, call, url: `http://127.0.0.1:${port}`, close: () => server.close() };
  }

  it("serves only the agent's own project, with its folder-bound key", async () => {
    const s = await serve();
    try {
      s.v.save({
        name: "A_TOKEN",
        service: "Other",
        value: `a_${CF}`,
        scope: [s.a.id],
        source: "settings",
      });
      s.v.save({
        name: "ALL_TOKEN",
        service: "Cloudflare",
        value: `all_${CF}`,
        source: "settings",
      });
      const keyA = agentKeyFor(s.a.path);
      const keyB = agentKeyFor(s.b.path);

      expect(await s.call("", { op: "list", cwd: s.a.path })).toMatchObject({ status: 403 });
      expect(await s.call("nope.bad", { op: "list", cwd: s.a.path })).toMatchObject({
        status: 403,
      });

      const listA = await s.call(keyA, { op: "list", cwd: s.a.path });
      expect(listA.status).toBe(200);
      expect(listA.body).toContain("A_TOKEN");
      expect(listA.body).not.toContain(CF);
      expect(await s.call(keyA, { op: "get", name: "A_TOKEN", cwd: join(s.a.path) })).toEqual({
        status: 200,
        body: `a_${CF}`,
      });
      // A's key, naming B's folder: refused.
      expect(await s.call(keyA, { op: "get", name: "ALL_TOKEN", cwd: s.b.path })).toMatchObject({
        status: 403,
      });
      // B's agent can't see A's secret.
      expect(await s.call(keyB, { op: "get", name: "A_TOKEN", cwd: s.b.path })).toMatchObject({
        status: 404,
      });
      const env = await s.call(keyB, { op: "env", cwd: s.b.path });
      expect(env.body).toBe(`export ALL_TOKEN='all_${CF}'`);

      // An agent saves a token it created: for its own project.
      const set = await s.call(keyB, {
        op: "set",
        name: "WRANGLER_TOKEN",
        service: "Cloudflare",
        value: `w_${CF}\n`,
        cwd: s.b.path,
      });
      expect(set).toEqual({ status: 200, body: "WRANGLER_TOKEN" });
      expect(s.v.byName("WRANGLER_TOKEN")).toMatchObject({
        value: `w_${CF}`,
        scope: [s.b.id],
        source: "agent",
        service: "Cloudflare",
      });
      expect(
        await s.call(keyB, { op: "set", name: "bad name!", value: "x".repeat(20), cwd: s.b.path }),
      ).toMatchObject({ status: 200, body: "BAD_NAME" });
      expect(
        await s.call(keyB, { op: "set", name: "1", value: "abc", cwd: s.b.path }),
      ).toMatchObject({
        status: 400,
      });
    } finally {
      s.close();
    }
  });

  it.runIf(process.platform !== "win32")(
    "works as a command, with the value on stdin",
    async () => {
      const s = await serve();
      try {
        s.v.save({
          name: "A_TOKEN",
          service: "Other",
          value: `a_${CF}`,
          scope: [s.a.id],
          source: "settings",
        });
        const bin = join(s.root, "bin");
        installRigSecret(bin);
        const run = (args: string[], stdin = "") =>
          new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
            const p = spawn("sh", [join(bin, "rig-secret"), ...args], {
              cwd: s.a.path,
              env: {
                PATH: process.env.PATH,
                RIG_AGENT_URL: s.url,
                RIG_AGENT_KEY: agentKeyFor(s.a.path),
              },
            });
            let out = "";
            let err = "";
            p.stdout.on("data", (d) => (out += d));
            p.stderr.on("data", (d) => (err += d));
            p.on("close", (code) => resolve({ code, out, err }));
            p.stdin.end(stdin);
          });
        expect(await run(["list"])).toMatchObject({ code: 0, out: "A_TOKEN\tOther\n" });
        expect(await run(["get", "A_TOKEN"])).toMatchObject({ code: 0, out: `a_${CF}` });
        expect(await run(["get", "NOPE"])).toMatchObject({
          code: 1,
          err: expect.stringMatching(/No secret called NOPE/),
        });
        expect(
          await run(["set", "MADE_TOKEN", "--service", "Cloudflare"], `m_${CF}`),
        ).toMatchObject({
          code: 0,
          out: "MADE_TOKEN\n",
        });
        expect(s.v.byName("MADE_TOKEN")).toMatchObject({
          value: `m_${CF}`,
          scope: [s.a.id],
          source: "agent",
        });
        expect((await run(["env"])).out).toContain(`export MADE_TOKEN='m_${CF}'`);
        expect(await run(["bogus"])).toMatchObject({ code: 2 });
      } finally {
        s.close();
      }
    },
  );
});
