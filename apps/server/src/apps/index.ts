/**
 * The Apps catalog behind the right-hand rail: which apps there are, which the user added, and
 * the commands the rail and its windows use. GitHub, Linear, Jira and Slack keep their own code
 * and settings (they're "builtin" here); every other app is a connector in this folder.
 */
import type {
  AppActionResult,
  AppCatalogEntry,
  AppId,
  AppsState,
  AppViewResult,
} from "@rigcode/contracts";
import { findBinary } from "../agents/detect.js";
import { getIssueTrackersStatus } from "../issue-trackers.js";
import { slackStatus } from "../slack.js";
import { figma } from "./figma.js";
import { googleCalendar } from "./google-calendar.js";
import { googleDrive } from "./google-drive.js";
import { notion } from "./notion.js";
import { posthog } from "./posthog.js";
import { sentry } from "./sentry.js";
import { appsFileExists, readApps, updateApps } from "./store.js";
import { type AppConnector, type AppCtx, AppError, type Creds } from "./types.js";

export { AppError };

/**
 * Connectors, in catalog order. Google Drive (google-drive.ts) is written but not offered yet:
 * reading Drive needs a restricted Google scope, and Google verifies those only with a yearly
 * paid security assessment, which Rig can't depend on (AGENTS.md). It's the maintainer's call.
 */
export const CONNECTORS: AppConnector[] = [sentry, posthog, figma, notion, googleCalendar];
/** Written and tested, not in the catalog (see above). */
export const UNLISTED: AppConnector[] = [googleDrive];

type Builtin = Omit<AppCatalogEntry, "added" | "connected" | "account">;

const BUILTIN: Builtin[] = [
  {
    id: "github",
    label: "GitHub",
    description:
      "Pull requests, issues and leftover branches of this repo, with reviews and merges.",
    category: "Code",
    auth: "builtin",
    fields: [],
    views: [],
  },
  {
    id: "gitlab",
    label: "GitLab",
    description: "Merge requests and leftover branches of this repo, with the glab CLI.",
    category: "Code",
    auth: "builtin",
    fields: [],
    views: [],
  },
  {
    id: "bitbucket",
    label: "Bitbucket",
    description: "Pull requests and leftover branches of this repo, with a Bitbucket API token.",
    category: "Code",
    auth: "builtin",
    fields: [],
    views: [],
  },
  {
    id: "linear",
    label: "Linear",
    description: "Your issues by status. Move them along or hand one to the agent.",
    category: "Issues",
    auth: "builtin",
    fields: [],
    views: [],
  },
  {
    id: "jira",
    label: "Jira",
    description: "Your Jira Cloud issues by status, with status changes right here.",
    category: "Issues",
    auth: "builtin",
    fields: [],
    views: [],
  },
  {
    id: "slack",
    label: "Slack",
    description: "Channels, mentions and search. Read threads and reply without leaving Rig.",
    category: "Chat",
    auth: "builtin",
    fields: [],
    views: [],
  },
];

/** Tests (and a maintainer trying it) reach unlisted connectors. */
let unlistedOn = process.env.RIG_UNLISTED_APPS === "1";
export function allowUnlisted(on: boolean) {
  unlistedOn = on;
}

export type AppsDeps = { fetch?: typeof fetch; env?: NodeJS.ProcessEnv };

function connector(id: AppId): AppConnector {
  const c =
    CONNECTORS.find((x) => x.id === id) ??
    (unlistedOn ? UNLISTED.find((x) => x.id === id) : undefined);
  if (!c) throw new AppError("That app is set up in Settings → Integrations.");
  return c;
}

function ctxFor(id: AppId, deps: AppsDeps, creds?: Creds): AppCtx {
  return {
    creds: creds ?? readApps().creds[id] ?? {},
    fetch: deps.fetch ?? fetch,
    env: deps.env ?? process.env,
    save: (next) =>
      updateApps((d) => {
        // Removed while a token refresh was running: stay forgotten.
        if (d.creds[id]) d.creds[id] = next;
      }),
  };
}

/** Whether a builtin app has its sign-in (GitHub's and GitLab's are checked by the rail). */
function builtinConnected(id: AppId): boolean {
  if (id === "slack") return slackStatus().configured;
  const t = getIssueTrackersStatus();
  if (id === "linear") return t.linear.configured;
  if (id === "jira") return t.jira.configured;
  if (id === "bitbucket") return t.bitbucket.configured;
  return true;
}

/**
 * The first time, someone who already used Rig keeps the rail they had: GitHub (always shown
 * before), GitLab when glab is installed, and the apps they connected in Rig (Linear, Jira,
 * Slack, Bitbucket). A new install starts empty. Everything else waits to be added.
 */
function firstRun(existingUser: boolean) {
  if (appsFileExists()) return;
  updateApps((d) => {
    if (!existingUser) return;
    const connected = (["linear", "jira", "slack", "bitbucket"] as AppId[]).filter((id) => {
      try {
        return builtinConnected(id);
      } catch {
        return false;
      }
    });
    d.added = ["github", ...(findBinary(["glab"]) ? (["gitlab"] as AppId[]) : []), ...connected];
  });
}

/** Set once by the server: whether this Rig already had projects before Apps existed. */
let existing = () => false;
export function setExistingUser(check: () => boolean) {
  existing = check;
}

export function appsState(): AppsState {
  firstRun(existing());
  const data = readApps();
  const added = new Set(data.added);
  const apps: AppCatalogEntry[] = [
    ...BUILTIN.map((b) => {
      let connected = false;
      try {
        connected = builtinConnected(b.id);
      } catch {}
      return { ...b, added: added.has(b.id), connected };
    }),
    ...[...CONNECTORS, ...(unlistedOn ? UNLISTED : [])].map((c) => ({
      id: c.id,
      label: c.label,
      description: c.description,
      category: c.category,
      auth: c.auth,
      // Secret values never go back to the UI.
      fields: c.fields,
      helpUrl: c.helpUrl,
      views: c.views,
      added: added.has(c.id),
      connected: !!data.creds[c.id] && Object.keys(data.creds[c.id] ?? {}).length > 0,
      account: data.accounts[c.id] ?? null,
    })),
  ];
  return { apps };
}

/** Adds an app. Token apps check their fields with the app first, then save them. */
export async function addApp(
  id: AppId,
  fields: Record<string, string> | undefined,
  deps: AppsDeps = {},
): Promise<AppsState> {
  firstRun(existing());
  const builtin = BUILTIN.some((b) => b.id === id);
  if (!builtin) {
    const c = connector(id);
    if (c.auth === "token") {
      const creds: Creds = {};
      for (const f of c.fields) {
        const v = fields?.[f.key]?.trim();
        if (v) creds[f.key] = v;
        else if (!f.optional) throw new AppError(`${f.label} is required.`);
      }
      const account = await c.verify(ctxFor(id, deps, creds));
      updateApps((d) => {
        d.creds[id] = creds;
        if (account) d.accounts[id] = account;
        else delete d.accounts[id];
      });
    } else if (!readApps().creds[id]) throw new AppError(`Sign in to ${c.label} first.`);
  }
  updateApps((d) => {
    if (!d.added.includes(id)) d.added.push(id);
  });
  return appsState();
}

/** Takes an app off the rail and forgets the sign-in Rig saved for it. */
export function removeApp(id: AppId): AppsState {
  firstRun(existing());
  updateApps((d) => {
    d.added = d.added.filter((x) => x !== id);
    delete d.creds[id];
    delete d.accounts[id];
  });
  return appsState();
}

/** OAuth apps: starts the sign-in and returns the page to open. Finishes by itself. */
export async function signInApp(
  id: AppId,
  onDone: () => void,
  deps: AppsDeps = {},
): Promise<{ url: string }> {
  const c = connector(id);
  if (!c.signIn) throw new AppError(`${c.label} signs in with a token.`);
  return c.signIn(ctxFor(id, deps), (creds, account) => {
    updateApps((d) => {
      d.creds[id] = creds;
      if (account) d.accounts[id] = account;
      if (!d.added.includes(id)) d.added.push(id);
    });
    onDone();
  });
}

function signedIn(id: AppId, deps: AppsDeps): { c: AppConnector; ctx: AppCtx } {
  const c = connector(id);
  const ctx = ctxFor(id, deps);
  if (!Object.keys(ctx.creds).length) throw new AppError(`Connect ${c.label} in Apps first.`);
  return { c, ctx };
}

export async function appView(
  id: AppId,
  view: string,
  opts: { query?: string; parent?: string },
  deps: AppsDeps = {},
): Promise<AppViewResult> {
  const { c, ctx } = signedIn(id, deps);
  if (!c.views.some((v) => v.id === view))
    throw new AppError(`${c.label} has no list called ${view}.`);
  return c.list(ctx, view, opts);
}

export async function appContext(id: AppId, item: string, deps: AppsDeps = {}) {
  const { c, ctx } = signedIn(id, deps);
  return { text: await c.context(ctx, item) };
}

export async function appAction(
  id: AppId,
  action: string,
  item: string | undefined,
  input: Record<string, string> | undefined,
  deps: AppsDeps = {},
): Promise<AppActionResult> {
  const { c, ctx } = signedIn(id, deps);
  return c.act(ctx, action, item, input ?? {});
}
