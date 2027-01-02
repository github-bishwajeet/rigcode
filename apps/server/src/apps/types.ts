/**
 * An app in the right-hand rail: a service Rig talks to with the user's own sign-in (a token they
 * paste, or Google's sign-in), to list what matters there and act on it. Each connector is one
 * file in this folder; index.ts lists them.
 */
import type {
  AppAction,
  AppActionResult,
  AppCatalogEntry,
  AppField,
  AppId,
  AppView,
  AppViewResult,
} from "@rigcode/contracts";

/** Saved sign-in values for one app (tokens, org slugs, OAuth refresh tokens). */
export type Creds = Record<string, string>;

export type AppCtx = {
  creds: Creds;
  fetch: typeof fetch;
  env: NodeJS.ProcessEnv;
  /** Saves changed sign-in values (a refreshed OAuth token). */
  save: (creds: Creds) => void;
};

/** A message meant for the user: shown as is. */
export class AppError extends Error {}

export interface AppConnector {
  id: AppId;
  label: string;
  description: string;
  category: AppCatalogEntry["category"];
  auth: "token" | "oauth";
  /** Sign-in fields for token apps. */
  fields: AppField[];
  helpUrl?: string;
  /** Something to know before connecting, shown on the app's page. */
  note?: string;
  views: AppView[];
  /** Checks the sign-in and returns who it is, for "Signed in as". Throws AppError when wrong. */
  verify(ctx: AppCtx): Promise<string | null>;
  list(
    ctx: AppCtx,
    view: string,
    opts: { query?: string; parent?: string },
  ): Promise<AppViewResult>;
  /** The item written out for the agent, in Markdown. */
  context(ctx: AppCtx, id: string): Promise<string>;
  /**
   * OAuth apps: returns the sign-in page to open, and calls `done` with the new sign-in once the
   * browser comes back.
   */
  signIn?(
    ctx: AppCtx,
    done: (creds: Creds, account: string | null) => void,
  ): Promise<{ url: string }>;
  act(
    ctx: AppCtx,
    action: string,
    id: string | undefined,
    input: Record<string, string>,
  ): Promise<AppActionResult>;
}

export type { AppAction, AppField, AppView };
