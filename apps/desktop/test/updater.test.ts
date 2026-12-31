import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
// @ts-expect-error: a plain .mjs script without types
import { rawPublicKey, signFeed } from "../../../scripts/update-sign.mjs";
import {
  isHttps,
  isSafeBundlePath,
  isSafeLinkTarget,
  UPDATE_PUBLIC_KEY,
  verifyFeed,
} from "../src/feed";

vi.mock("electron", () => ({
  app: { isPackaged: true, getVersion: () => "1.4.0", getAppPath: () => "/nowhere" },
}));
const { checkManifest, fetchSignedFeed } = await import("../src/updater");

// A key made for these tests only; the release key is the owner's (scripts/update-key.mjs).
const { privateKey } = generateKeyPairSync("ed25519");
const publicKey: string = rawPublicKey(privateKey);
const other = rawPublicKey(generateKeyPairSync("ed25519").privateKey);

const FEED = "https://example.test/latest.json";
const manifest = {
  version: "1.5.0",
  url: "https://github.com/github-bishwajeet/rigcode/releases/download/v1.5.0/Rig-macOS-arm64.dmg",
  sha256: "a".repeat(64),
  size: 1,
  packs: [
    {
      name: "app",
      id: "0123456789abcdef",
      file: "rig-app-0123456789abcdef.tar.gz",
      url: "https://github.com/github-bishwajeet/rigcode/releases/download/v1.5.0/rig-app-0123456789abcdef.tar.gz",
      size: 1,
      sha256: "b".repeat(64),
    },
  ],
  files: [
    { p: "Contents/Info.plist", k: "f", h: "c".repeat(64), s: 1, pk: "app" },
    {
      p: "Contents/Frameworks/Electron Framework.framework/Electron Framework",
      k: "l",
      t: "Versions/Current/Electron Framework",
      pk: "electron",
    },
  ],
};

/** A fetch that serves the feed and, if given, its signature. */
function serve(body: string, signature: string | null): typeof fetch {
  return (async (url: string | URL) => {
    if (String(url) === FEED) return new Response(body);
    if (String(url) === `${FEED}.sig` && signature !== null) return new Response(signature);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

const signed = (body: string) => sign(null, Buffer.from(body), privateKey).toString("base64");

describe("signed update feed", () => {
  const body = `${JSON.stringify(manifest, null, 2)}\n`;

  it("accepts a feed signed with the pinned key", async () => {
    const m = await fetchSignedFeed(FEED, publicKey, serve(body, signed(body)));
    expect(m.version).toBe("1.5.0");
  });

  it("refuses an unsigned feed", async () => {
    await expect(fetchSignedFeed(FEED, publicKey, serve(body, null))).rejects.toThrow(
      /isn't signed/,
    );
  });

  it("refuses a feed changed after signing", async () => {
    const changed = body.replace("1.5.0", "1.5.1");
    await expect(fetchSignedFeed(FEED, publicKey, serve(changed, signed(body)))).rejects.toThrow(
      /isn't signed/,
    );
  });

  it("refuses a feed signed with another key", async () => {
    await expect(fetchSignedFeed(FEED, other, serve(body, signed(body)))).rejects.toThrow(
      /isn't signed/,
    );
  });

  it("pins a real release key, and a test key's signature doesn't pass it", async () => {
    expect(Buffer.from(UPDATE_PUBLIC_KEY, "base64")).toHaveLength(32);
    expect(verifyFeed(Buffer.from(body), signed(body))).toBe(false);
  });

  it("verifies what scripts/update-sign.mjs writes", async () => {
    const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "rig-feed-"));
    try {
      const path = join(dir, "latest.json");
      writeFileSync(path, body);
      const sig = readFileSync(signFeed(path, privateKey), "utf8");
      expect(verifyFeed(readFileSync(path), sig, publicKey)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("feed contents", () => {
  const check = (m: unknown) => checkManifest(m as never, "darwin", false);

  it("accepts a normal release", () => {
    expect(() => check(manifest)).not.toThrow();
  });

  it("refuses paths that leave the bundle", () => {
    for (const p of ["/etc/passwd", "../x", "Contents/../../x", "Contents//x", "C:/x", "a\\b"])
      expect(() =>
        check({ ...manifest, files: [{ p, k: "f", h: "c".repeat(64), s: 1, pk: "app" }] }),
      ).toThrow(/invalid/);
  });

  it("refuses symlinks that point out of the bundle", () => {
    for (const t of ["/usr/bin", "../../../../x", "../../.."])
      expect(() =>
        check({ ...manifest, files: [{ p: "Contents/Resources/x", k: "l", t, pk: "app" }] }),
      ).toThrow(/invalid/);
  });

  it("refuses pack file names that aren't plain names", () => {
    const pack = { ...manifest.packs[0], file: "../../evil.tar.gz" };
    expect(() => check({ ...manifest, packs: [pack] })).toThrow(/invalid/);
  });

  it("refuses downloads over plain http", () => {
    expect(() => check({ ...manifest, url: "http://example.test/Rig.dmg" })).toThrow(/invalid/);
    const pack = { ...manifest.packs[0], url: "http://example.test/p.tar.gz" };
    expect(() => check({ ...manifest, packs: [pack] })).toThrow(/invalid/);
  });

  it("refuses a version that isn't x.y.z", () => {
    expect(() => check({ ...manifest, version: "../1.5.0" })).toThrow(/invalid/);
  });
});

describe("path helpers", () => {
  it("keeps paths inside the bundle", () => {
    expect(isSafeBundlePath("Contents/MacOS/Rig")).toBe(true);
    expect(isSafeBundlePath("Contents/./MacOS")).toBe(false);
    expect(isSafeLinkTarget("Contents/Frameworks/A.framework/A", "Versions/Current/A")).toBe(true);
    expect(isSafeLinkTarget("Contents/x", "../Info.plist")).toBe(true);
    expect(isSafeLinkTarget("Contents/x", "../../../x")).toBe(false);
    expect(isHttps("https://github.com/")).toBe(true);
    expect(isHttps("file:///etc/passwd")).toBe(false);
  });
});
