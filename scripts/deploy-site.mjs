#!/usr/bin/env node
// Deploys Rig's website: site/ to rig.jeetstack.com (a static Worker, site.wrangler.toml), and a
// permanent redirect to it at rigcode.pages.dev, the old address. Some internet providers block
// every *.pages.dev site, so nothing should send people there; the redirect only moves old links
// along where pages.dev still loads.
//
//   bun run site:deploy
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wrangler = (args) =>
  execFileSync("bunx", ["wrangler@4", ...args], { cwd: root, stdio: "inherit" });

wrangler(["deploy", "-c", "site.wrangler.toml"]);

const dir = mkdtempSync(join(tmpdir(), "rig-pages-redirect-"));
try {
  writeFileSync(join(dir, "_redirects"), "/* https://rig.jeetstack.com/:splat 301\n");
  writeFileSync(
    join(dir, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=https://rig.jeetstack.com/"><link rel="canonical" href="https://rig.jeetstack.com/"><title>Rig moved</title><p>Rig\'s website is now at <a href="https://rig.jeetstack.com/">rig.jeetstack.com</a>.</p>\n',
  );
  wrangler(["pages", "deploy", dir, "--project-name=rigcode", "--branch=main"]);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
