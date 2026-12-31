/**
 * Persist Linear / Jira / Bitbucket credentials under ~/.rigcode and mirror them into process.env
 * so wave-git issues.list (and other soft paths) keep working without shell exports.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { IssueTrackersStatus } from "@rigcode/contracts";
import { dataDir } from "./config.js";
import { keepFromAgents } from "./guard.js";

const FILE = "issue-trackers.json";

export type IssueTrackersFile = {
  linearApiKey?: string;
  jiraBaseUrl?: string;
  jiraEmail?: string;
  jiraApiToken?: string;
  bitbucketUser?: string;
  bitbucketApiToken?: string;
};

export type { IssueTrackersStatus };

export type IssueTrackersConfigureInput = {
  /** Pass null to clear; omit to leave unchanged. Empty string clears. */
  linearApiKey?: string | null;
  jiraBaseUrl?: string | null;
  jiraEmail?: string | null;
  jiraApiToken?: string | null;
  bitbucketUser?: string | null;
  bitbucketApiToken?: string | null;
};

function filePath(): string {
  return join(dataDir(), FILE);
}

function readFile(): IssueTrackersFile {
  const p = filePath();
  if (!existsSync(p)) return {};
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const o = raw as Record<string, unknown>;
    const out: IssueTrackersFile = {};
    if (typeof o.linearApiKey === "string" && o.linearApiKey.trim()) {
      out.linearApiKey = o.linearApiKey.trim();
    }
    if (typeof o.jiraBaseUrl === "string" && o.jiraBaseUrl.trim()) {
      out.jiraBaseUrl = o.jiraBaseUrl.trim().replace(/\/+$/, "");
    }
    if (typeof o.jiraEmail === "string" && o.jiraEmail.trim()) {
      out.jiraEmail = o.jiraEmail.trim();
    }
    if (typeof o.jiraApiToken === "string" && o.jiraApiToken.trim()) {
      out.jiraApiToken = o.jiraApiToken.trim();
    }
    if (typeof o.bitbucketUser === "string" && o.bitbucketUser.trim()) {
      out.bitbucketUser = o.bitbucketUser.trim();
    }
    if (typeof o.bitbucketApiToken === "string" && o.bitbucketApiToken.trim()) {
      out.bitbucketApiToken = o.bitbucketApiToken.trim();
    }
    return out;
  } catch {
    return {};
  }
}

function writeFile(data: IssueTrackersFile): void {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  const clean: IssueTrackersFile = {};
  if (data.linearApiKey) clean.linearApiKey = data.linearApiKey;
  if (data.jiraBaseUrl) clean.jiraBaseUrl = data.jiraBaseUrl;
  if (data.jiraEmail) clean.jiraEmail = data.jiraEmail;
  if (data.jiraApiToken) clean.jiraApiToken = data.jiraApiToken;
  if (data.bitbucketUser) clean.bitbucketUser = data.bitbucketUser;
  if (data.bitbucketApiToken) clean.bitbucketApiToken = data.bitbucketApiToken;
  writeFileSync(filePath(), `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
}

function maskSecret(value: string | undefined | null): string | null {
  if (!value || !value.trim()) return null;
  const v = value.trim();
  if (v.length <= 8) return "••••••••";
  return `${v.slice(0, 4)}…${v.slice(-4)}`;
}

/** Settings-saved keys go in Rig's own environment for its own calls, never agents'. */
function applyToEnv(data: IssueTrackersFile): void {
  const set = (name: string, value: string | undefined) => {
    if (!value) return;
    process.env[name] = value;
    keepFromAgents(name);
  };
  set("LINEAR_API_KEY", data.linearApiKey);
  set("JIRA_BASE_URL", data.jiraBaseUrl);
  set("JIRA_EMAIL", data.jiraEmail);
  set("JIRA_API_TOKEN", data.jiraApiToken);
  set("BITBUCKET_USER", data.bitbucketUser);
  set("BITBUCKET_API_TOKEN", data.bitbucketApiToken);
}

/** Call once at server boot (after loadRigEnv) so Settings-saved keys win over empty env. */
export function loadIssueTrackersIntoEnv(): void {
  applyToEnv(readFile());
}

function normalizeOptional(v: string | null | undefined): string | undefined {
  if (v === undefined) return undefined;
  if (v === null) return undefined;
  const t = v.trim();
  return t.length ? t : undefined;
}

export function getIssueTrackersStatus(): IssueTrackersStatus {
  const file = readFile();
  const linearKey = file.linearApiKey || process.env.LINEAR_API_KEY?.trim() || "";
  const linearFromFile = Boolean(file.linearApiKey);
  const linearFromEnv = Boolean(process.env.LINEAR_API_KEY?.trim()) && !linearFromFile;

  const jiraUrl = file.jiraBaseUrl || process.env.JIRA_BASE_URL?.trim() || "";
  const jiraEmail = file.jiraEmail || process.env.JIRA_EMAIL?.trim() || "";
  const jiraToken = file.jiraApiToken || process.env.JIRA_API_TOKEN?.trim() || "";
  const jiraFromFile = Boolean(file.jiraBaseUrl || file.jiraEmail || file.jiraApiToken);
  const jiraConfigured = Boolean(jiraUrl && jiraEmail && jiraToken);
  const jiraFromEnv =
    Boolean(
      process.env.JIRA_BASE_URL?.trim() &&
        process.env.JIRA_EMAIL?.trim() &&
        process.env.JIRA_API_TOKEN?.trim(),
    ) && !jiraFromFile;

  const bbUser = file.bitbucketUser || process.env.BITBUCKET_USER?.trim() || "";
  const bbToken = file.bitbucketApiToken || process.env.BITBUCKET_API_TOKEN?.trim() || "";
  const bbFromFile = Boolean(file.bitbucketUser || file.bitbucketApiToken);
  const bbConfigured = Boolean(bbUser && bbToken);

  return {
    implemented: true,
    linear: {
      configured: Boolean(linearKey),
      source: linearFromFile ? "settings" : linearFromEnv ? "env" : "none",
      hint: linearKey
        ? "Connected — GitHub issues take priority when the repo remote is GitHub; otherwise Linear is used."
        : "Add a Linear personal API key (Settings → Integrations, or LINEAR_API_KEY).",
    },
    jira: {
      configured: jiraConfigured,
      source: jiraFromFile ? "settings" : jiraFromEnv ? "env" : "none",
      hint: jiraConfigured
        ? "Connected — your Jira issues by status from the right rail."
        : "Needs base URL, email, and API token (Settings → Integrations, or JIRA_* env).",
    },
    bitbucket: {
      configured: bbConfigured,
      source: bbFromFile ? "settings" : bbConfigured ? "env" : "none",
      hint: bbConfigured
        ? "Connected — pull requests and leftover branches for Bitbucket repos."
        : "Needs your Atlassian email and an API token (or BITBUCKET_USER / BITBUCKET_API_TOKEN).",
    },
    linearApiKeyPreview: maskSecret(linearKey || null),
    jiraBaseUrl: jiraUrl || null,
    jiraEmail: jiraEmail || null,
    jiraApiTokenPreview: maskSecret(jiraToken || null),
    bitbucketUser: bbUser || null,
    bitbucketApiTokenPreview: maskSecret(bbToken || null),
  };
}

export function configureIssueTrackers(input: IssueTrackersConfigureInput): IssueTrackersStatus {
  const cur = readFile();
  const next: IssueTrackersFile = { ...cur };

  if (input.linearApiKey !== undefined) {
    const v = normalizeOptional(input.linearApiKey);
    if (v) next.linearApiKey = v;
    else delete next.linearApiKey;
  }
  if (input.jiraBaseUrl !== undefined) {
    const v = normalizeOptional(input.jiraBaseUrl);
    if (v) next.jiraBaseUrl = v.replace(/\/+$/, "");
    else delete next.jiraBaseUrl;
  }
  if (input.jiraEmail !== undefined) {
    const v = normalizeOptional(input.jiraEmail);
    if (v) next.jiraEmail = v;
    else delete next.jiraEmail;
  }
  if (input.jiraApiToken !== undefined) {
    const v = normalizeOptional(input.jiraApiToken);
    if (v) next.jiraApiToken = v;
    else delete next.jiraApiToken;
  }

  for (const k of ["bitbucketUser", "bitbucketApiToken"] as const) {
    if (input[k] === undefined) continue;
    const v = normalizeOptional(input[k]);
    if (v) next[k] = v;
    else delete next[k];
  }

  writeFile(next);

  // Clear env keys we removed so status doesn't keep showing stale process.env from a prior save.
  if (!next.linearApiKey && input.linearApiKey !== undefined) {
    delete process.env.LINEAR_API_KEY;
  }
  if (!next.jiraBaseUrl && input.jiraBaseUrl !== undefined) {
    delete process.env.JIRA_BASE_URL;
  }
  if (!next.jiraEmail && input.jiraEmail !== undefined) {
    delete process.env.JIRA_EMAIL;
  }
  if (!next.jiraApiToken && input.jiraApiToken !== undefined) {
    delete process.env.JIRA_API_TOKEN;
  }
  if (!next.bitbucketUser && input.bitbucketUser !== undefined) {
    delete process.env.BITBUCKET_USER;
  }
  if (!next.bitbucketApiToken && input.bitbucketApiToken !== undefined) {
    delete process.env.BITBUCKET_API_TOKEN;
  }

  applyToEnv(next);
  return getIssueTrackersStatus();
}
