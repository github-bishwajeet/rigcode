import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Runtime, type RuntimeSpec } from "../src/runtime";

vi.mock("electron", () => ({ app: { isPackaged: true } }));
const { inlineScriptString } = await import("../src/writer");

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(contents: string) {
  const root = mkdtempSync(join(tmpdir(), "rig-runtime-"));
  dirs.push(root);
  const spec: RuntimeSpec = {
    claude: {
      version: "9.9.9",
      sha256: createHash("sha256").update("the real binary").digest("hex"),
      size: Buffer.byteLength("the real binary"),
      sources: [{ url: "https://registry.npmjs.org/x.tgz", path: "package/claude" }],
    },
  };
  const dir = Runtime.dir(root, spec);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claude"), contents);
  return { root, spec, dir };
}

describe("Claude runtime check", () => {
  it("hashes the binary once, then trusts it while it's unchanged", async () => {
    const { root, spec, dir } = setup("the real binary");
    // An old-style marker (just the hash) isn't enough: the file is hashed.
    writeFileSync(join(dir, ".verified"), `${spec.claude.sha256}\n`);
    expect(Runtime.recorded(root, spec)).toBe(false);
    expect(await Runtime.installed(root, spec)).toBe(true);
    expect(Runtime.recorded(root, spec)).toBe(true);
  });

  it("deletes a binary that was swapped, even with the right size and marker", async () => {
    const { root, spec, dir } = setup("the real binary");
    expect(await Runtime.installed(root, spec)).toBe(true);
    // Same size, different bytes: a new file (new inode and mtime) under the same name.
    rmSync(join(dir, "claude"));
    writeFileSync(join(dir, "claude"), "the fake binary");
    expect(readFileSync(join(dir, ".verified"), "utf8")).toContain(spec.claude.sha256);
    expect(Runtime.recorded(root, spec)).toBe(false);
    expect(await Runtime.installed(root, spec)).toBe(false);
    expect(existsSync(join(dir, "claude"))).toBe(false);
  });
});

describe("writing help card", () => {
  it("can't end its inline script early", () => {
    const s = inlineScriptString("</script><script>alert(1)</script>\u2028");
    expect(s).not.toContain("<");
    expect(s).not.toContain("\u2028");
    expect(JSON.parse(s)).toBe("</script><script>alert(1)</script>\u2028");
  });
});
