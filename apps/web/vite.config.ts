import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * In dev, the Rig server may pick a different port if 4580 is busy, so the UI asks
 * Vite where it is. Vite reads ~/.rigcode/server.json, written by the server on start.
 */
function rigServerLocator(): Plugin {
  const dir = process.env.RIG_DATA_DIR ?? join(homedir(), ".rigcode");
  const file = join(dir, "server.json");
  return {
    name: "rig-server-locator",
    configureServer(server) {
      server.middlewares.use("/__rig/server", (_req, res) => {
        try {
          const { port } = JSON.parse(readFileSync(file, "utf8")) as { port: number };
          // The window's key (apps/server/src/local-key.ts), which the dev server writes to a
          // file only this user can read. Dev only: in the app, the desktop shell hands it over.
          const key = readFileSync(join(dir, "local-key"), "utf8").trim();
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(
            JSON.stringify({ wsUrl: `ws://127.0.0.1:${port}/ws?key=${encodeURIComponent(key)}` }),
          );
        } catch {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: "Rig server is not running yet" }));
        }
      });
    },
  };
}

/** Clerk's frontend API host, which a publishable key carries (`pk_live_<base64 "host$">`). */
function clerkHost(key: string | undefined): string | null {
  const encoded = key?.trim().match(/^pk_(?:live|test)_(.+)$/)?.[1];
  if (!encoded) return null;
  const host = Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "");
  return /^[a-z0-9.-]+$/i.test(host) ? host : null;
}

/**
 * The page's Content-Security-Policy, as a <meta> tag, for the builds the desktop app and the
 * phone app load (Rig on the web gets its policy from hosted/_headers instead, so the two never
 * stack up). Only Rig's own scripts run; the page talks only to Rig's server, the relay, GitHub's
 * API and Clerk. `frame-ancestors` only works as a header, so it isn't here.
 */
function contentSecurityPolicy(): Plugin {
  let policy = "";
  return {
    name: "rig-csp",
    configResolved(config) {
      if (process.env.VITE_RIG_WEB === "1") return;
      const clerk = clerkHost(
        config.env.VITE_CLERK_PUBLISHABLE_KEY ?? process.env.VITE_CLERK_PUBLISHABLE_KEY,
      );
      // Clerk's script and its bot check (Cloudflare Turnstile), when sign-in is built in.
      const clerkScripts = clerk ? [`https://${clerk}`, "https://challenges.cloudflare.com"] : [];
      // The phone app (built with --base ./, loaded from a file) reaches its computers on any
      // address of the local network, and their images and media come from there too.
      const phone = config.base === "./";
      const dev = config.command === "serve";
      const local = phone
        ? ["ws:", "wss:", "http:", "https:"]
        : ["ws://127.0.0.1:*", "http://127.0.0.1:*", "ws://localhost:*", "http://localhost:*"];
      const directives: Record<string, string[]> = {
        "default-src": ["'self'"],
        // Vite's dev server adds an inline script for hot reload; builds never have one.
        "script-src": ["'self'", ...(dev ? ["'unsafe-inline'"] : []), ...clerkScripts],
        "style-src": ["'self'", "'unsafe-inline'"],
        "img-src": ["'self'", "data:", "blob:", "https:", ...(phone ? ["http:"] : [])],
        "media-src": ["'self'", "data:", "blob:", ...(phone ? ["http:", "https:"] : [])],
        "font-src": ["'self'", "data:"],
        "connect-src": [
          "'self'",
          ...local,
          "wss://relay.jeetstack.com",
          "https://api.github.com",
          // The anonymous daily usage count (src/lib/usage.ts).
          "https://jeetstack.com",
          ...(clerk ? [`https://${clerk}`] : []),
        ],
        // Slack PDFs open in a blob: frame; Turnstile is a frame too.
        "frame-src": ["'self'", "blob:", ...(clerk ? ["https://challenges.cloudflare.com"] : [])],
        "worker-src": ["'self'", "blob:"],
        "object-src": ["'none'"],
        "base-uri": ["'none'"],
        "form-action": ["'self'"],
      };
      policy = Object.entries(directives)
        .map(([k, v]) => `${k} ${[...new Set(v)].join(" ")}`)
        .join("; ");
    },
    transformIndexHtml() {
      if (!policy) return;
      return [
        {
          tag: "meta",
          attrs: { "http-equiv": "Content-Security-Policy", content: policy },
          injectTo: "head-prepend",
        },
      ];
    },
  };
}

const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "package.json"), "utf8")) as {
  version: string;
};

export default defineConfig({
  define: {
    __RIG_VERSION__: JSON.stringify(pkg.version),
  },
  plugins: [react(), tailwindcss(), rigServerLocator(), contentSecurityPolicy()],
  resolve: { alias: { "@": resolve(import.meta.dirname, "src") } },
  server: { host: "127.0.0.1", port: 5173 },
});
