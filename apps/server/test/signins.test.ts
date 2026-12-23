import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { projectKey } from "../src/cloud/manager.js";
import {
  applySignIns,
  bundleHash,
  type Keychain,
  KeychainDenied,
  newSignInKey,
  openBundle,
  readSignIns,
  sealBundle,
} from "../src/cloud/signins.js";

let root: string;
let mac: string;
let cloud: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rig-signins-"));
  mac = join(root, "mac");
  cloud = join(root, "cloud");
  mkdirSync(mac);
  mkdirSync(cloud);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const put = (home: string, rel: string, body: string) => {
  mkdirSync(join(home, rel, ".."), { recursive: true });
  writeFileSync(join(home, rel), body);
};
const claude = (expiresAt: number, token: string) =>
  JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: `r-${token}`, expiresAt } });

/** A Keychain in memory. */
function keychain(
  items: Record<string, string> = {},
): Keychain & { items: Record<string, string> } {
  return {
    items,
    async read(s) {
      return items[s] ?? null;
    },
    async write(s, v) {
      items[s] = v;
      return true;
    },
  };
}

describe("sign-ins between the computer and the cloud", () => {
  it("carries Claude's Keychain login to the cloud's file, and a refreshed one back", async () => {
    const kc = keychain({ "Claude Code-credentials": claude(1000, "a") });
    const fromMac = await readSignIns({
      platform: "mac",
      home: mac,
      keychain: kc,
      from: "computer",
    });
    expect(Object.keys(fromMac.bundle.signIns)).toEqual(["claude"]);

    const cloudNow = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    const changed = await applySignIns({
      incoming: fromMac.bundle,
      mine: cloudNow.bundle,
      platform: "linux",
      home: cloud,
    });
    expect(changed).toEqual(["claude"]);
    const file = join(cloud, ".claude/.credentials.json");
    expect(JSON.parse(readFileSync(file, "utf8")).claudeAiOauth.accessToken).toBe("a");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // The cloud refreshes (its refresh token replaces the old one): the Mac takes the newer one.
    writeFileSync(file, claude(2000, "b"));
    const fromCloud = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    const macNow = await readSignIns({
      platform: "mac",
      home: mac,
      keychain: kc,
      from: "computer",
    });
    expect(
      await applySignIns({
        incoming: fromCloud.bundle,
        mine: macNow.bundle,
        platform: "mac",
        home: mac,
        keychain: kc,
      }),
    ).toEqual(["claude"]);
    expect(JSON.parse(kc.items["Claude Code-credentials"] ?? "").claudeAiOauth.accessToken).toBe(
      "b",
    );

    // An older login never replaces a newer one.
    const stale = await readSignIns({
      platform: "mac",
      home: mac,
      keychain: keychain({ "Claude Code-credentials": claude(1500, "old") }),
      from: "computer",
    });
    const cloudAgain = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    expect(
      await applySignIns({
        incoming: stale.bundle,
        mine: cloudAgain.bundle,
        platform: "linux",
        home: cloud,
      }),
    ).toEqual([]);
    expect(JSON.parse(readFileSync(file, "utf8")).claudeAiOauth.accessToken).toBe("b");
  });

  it("doesn't bounce a file login back and forth", async () => {
    put(mac, ".codex/auth.json", '{"tokens":{"a":1}}');
    const kc = keychain();
    const m1 = await readSignIns({ platform: "mac", home: mac, keychain: kc, from: "computer" });
    const c1 = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    expect(
      await applySignIns({ incoming: m1.bundle, mine: c1.bundle, platform: "linux", home: cloud }),
    ).toEqual(["codex"]);
    // The copy keeps the Mac's time, so the cloud's bundle isn't "newer" with the same content.
    const c2 = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    expect(
      await applySignIns({
        incoming: c2.bundle,
        mine: m1.bundle,
        platform: "mac",
        home: mac,
        keychain: kc,
      }),
    ).toEqual([]);
    expect(bundleHash(c2.bundle)).toBe(bundleHash(m1.bundle));
  });

  it("carries Claude Code's Bedrock or API-key settings into the cloud's own settings", async () => {
    put(
      mac,
      ".claude/settings.json",
      JSON.stringify({
        theme: "dark",
        env: { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "us-east-1" },
      }),
    );
    put(cloud, ".claude/settings.json", JSON.stringify({ permissions: { allow: ["Bash"] } }));
    const m = await readSignIns({
      platform: "mac",
      home: mac,
      keychain: keychain(),
      from: "computer",
    });
    expect(Object.keys(m.bundle.signIns)).toEqual(["claude-settings"]);
    const c = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    expect(
      await applySignIns({ incoming: m.bundle, mine: c.bundle, platform: "linux", home: cloud }),
    ).toEqual(["claude"]);
    const merged = JSON.parse(readFileSync(join(cloud, ".claude/settings.json"), "utf8"));
    expect(merged.env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    expect(merged.permissions.allow).toEqual(["Bash"]);
    expect(merged.theme).toBeUndefined();
    // Settled: the cloud's copy reads the same, so nothing moves on the next round either way.
    const c2 = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    expect(
      await applySignIns({ incoming: m.bundle, mine: c2.bundle, platform: "linux", home: cloud }),
    ).toEqual([]);
  });

  it("gives Gemini CLI the settings that say how it's signed in", async () => {
    put(mac, ".gemini/oauth_creds.json", JSON.stringify({ refresh_token: "x", expiry_date: 5 }));
    const m = await readSignIns({
      platform: "mac",
      home: mac,
      keychain: keychain(),
      from: "computer",
    });
    const c = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    await applySignIns({ incoming: m.bundle, mine: c.bundle, platform: "linux", home: cloud });
    const settings = JSON.parse(readFileSync(join(cloud, ".gemini/settings.json"), "utf8"));
    expect(settings.security.auth.selectedType).toBe("oauth-personal");
  });

  it("stops asking for a Keychain item the user said no to", async () => {
    const kc: Keychain = {
      async read() {
        throw new KeychainDenied("Claude Code-credentials");
      },
      async write() {
        return false;
      },
    };
    const r = await readSignIns({ platform: "mac", home: mac, keychain: kc, from: "computer" });
    expect(r.denied).toContain("Claude Code-credentials");
    expect(r.bundle.signIns.claude).toBeUndefined();
  });

  it("never sends Cursor's login back to the Mac", async () => {
    put(cloud, ".config/cursor/auth.json", '{"accessToken":"t","refreshToken":"r"}');
    const kc = keychain();
    const c = await readSignIns({ platform: "linux", home: cloud, from: "cloud" });
    const m = await readSignIns({ platform: "mac", home: mac, keychain: kc, from: "computer" });
    expect(
      await applySignIns({
        incoming: c.bundle,
        mine: m.bundle,
        platform: "mac",
        home: mac,
        keychain: kc,
      }),
    ).toEqual([]);
    expect(existsSync(join(mac, ".config/cursor/auth.json"))).toBe(false);
  });

  it("only opens with the right key", async () => {
    put(mac, ".pi/agent/auth.json", "{}");
    const b = (await readSignIns({ platform: "linux", home: mac, from: "computer" })).bundle;
    b.gh = { me: "ghp_secret" };
    const key = newSignInKey();
    const sealed = sealBundle(b, key);
    expect(sealed.toString("latin1")).not.toContain("ghp_secret");
    expect(openBundle(sealed, key)?.gh?.me).toBe("ghp_secret");
    expect(openBundle(sealed, newSignInKey())).toBeNull();
  });
});

describe("cloud computer project folders", () => {
  it("are readable and unique by project id", () => {
    expect(projectKey({ id: "3f2a9c1e-0000", name: "My App!" })).toBe("my-app-3f2a9c1e");
    expect(projectKey({ id: "abc", name: "***" })).toBe("project-abc");
  });
});
