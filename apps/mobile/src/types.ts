/** Subset of @rigcode/contracts used by the mobile console (kept local to avoid Expo workspace fights). */

export type ApprovalMode = "ask" | "auto_edits" | "auto" | "full";

export type ProviderId =
  | "claude"
  | "codex"
  | "gemini"
  | "opencode"
  | "cursor"
  | "pi"
  | "kiro"
  | "fx"
  | "grok"
  | "muse"
  | "agy";

export type Project = { id: string; name: string; path: string; createdAt: number };

export type Thread = {
  id: string;
  projectId: string;
  title: string;
  provider: string;
  model?: string | null;
  mode?: ApprovalMode;
  status: "idle" | "running";
  updatedAt: number;
  archivedAt?: number | null;
};

export type ProviderStatus = {
  id: ProviderId | string;
  name: string;
  supported: boolean;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  ready: boolean;
  detail: string | null;
  fix: string | null;
};

export type ApprovalOption = {
  id: string;
  label: string;
  kind: "allow" | "deny";
};

export type ThreadEvent = {
  seq: number;
  threadId: string;
  createdAt: number;
  type: string;
  text?: string;
  name?: string;
  toolName?: string;
  toolUseId?: string;
  approvalId?: string;
  title?: string;
  input?: Record<string, unknown>;
  options?: ApprovalOption[];
  content?: string;
  isError?: boolean;
  outcome?: string;
  message?: string;
  durationMs?: number;
  costUsd?: number;
  tokens?: number;
  [key: string]: unknown;
};

export type ServerInfo = {
  version: string;
  pid: number;
  dataDir: string;
  warnings: string[];
  pairingEnabled?: boolean;
};

export type ServerMessage =
  | {
      type: "snapshot";
      projects: Project[];
      threads: Thread[];
      providers: ProviderStatus[];
      server: ServerInfo;
    }
  | { type: "providers"; providers: ProviderStatus[] }
  | { type: "project.upserted"; project: Project }
  | { type: "project.removed"; projectId: string }
  | { type: "thread.upserted"; thread: Thread }
  | { type: "thread.removed"; threadId: string }
  | { type: "event"; event: ThreadEvent }
  | { type: "delta"; threadId: string; text: string; reasoning?: boolean }
  | { type: "ack"; id: string; ok: true; result?: unknown }
  | { type: "ack"; id: string; ok: false; error: string };

export type Command =
  | { type: "thread.history"; threadId: string; afterSeq: number }
  | { type: "thread.create"; projectId: string; provider?: string; model?: string | null }
  | { type: "thread.rename"; threadId: string; title: string }
  | { type: "thread.setArchived"; threadId: string; archived: boolean }
  | { type: "thread.delete"; threadId: string }
  | { type: "thread.setMode"; threadId: string; mode: ApprovalMode }
  | { type: "thread.setProvider"; threadId: string; provider: string }
  | { type: "thread.setModel"; threadId: string; model: string | null }
  | { type: "turn.send"; threadId: string; text: string }
  | { type: "turn.interrupt"; threadId: string }
  | {
      type: "approval.respond";
      threadId: string;
      approvalId: string;
      decision: "allow" | "deny";
      optionId?: string;
    }
  | { type: "providers.list"; refresh?: boolean }
  | { type: "git.status"; projectId: string; threadId?: string }
  | { type: "git.commit"; projectId: string; threadId?: string; message: string; paths?: string[] }
  | { type: "git.push"; projectId: string; threadId?: string }
  | {
      type: "git.createPr";
      projectId: string;
      threadId?: string;
      title?: string;
      body?: string;
    }
  | { type: "issues.status" }
  | {
      type: "issues.configure";
      linearApiKey?: string | null;
      jiraBaseUrl?: string | null;
      jiraEmail?: string | null;
      jiraApiToken?: string | null;
    }
  | { type: "issues.list"; projectId?: string; query?: string }
  | { type: "integrations.detect"; projectId?: string; refresh?: boolean }
  | { type: "account.status" };

export type PairSession = {
  host: string;
  port: number;
  /** Legacy LAN pairing code, or empty when using clerkJwt. */
  token: string;
  /** Clerk session JWT — preferred when signed into the same Rig account. */
  clerkJwt?: string;
};

export type DiscoverInfo = {
  app: string;
  version: string;
  port: number;
  name: string;
  /** Sent by Rig before 1.5 only. */
  accountUserId: string | null;
  accountEmail: string | null;
  /** Rig 1.5 and later: sha256(`${salt}:${userId}`) in hex, with a fresh salt each time. */
  accountMatch?: { salt: string; hash: string } | null;
  pairingEnabled: boolean;
};

export type IssueLink = {
  id: string;
  tracker: string;
  key: string;
  title: string | null;
  url: string | null;
  state?: string | null;
};

export type IssuesListResult = {
  issues: IssueLink[];
  tracker?: string;
  implemented: boolean;
};

export type DetectedIntegration = {
  id: string;
  label: string;
  presence: "connected" | "detected" | "available";
  detail: string;
  canBrowse: boolean;
};

export type IntegrationsDetectResult = {
  implemented: true;
  integrations: DetectedIntegration[];
};

export type IssueTrackersStatus = {
  implemented: true;
  linear: { configured: boolean; source: string; hint: string };
  jira: { configured: boolean; source: string; hint: string };
  linearApiKeyPreview: string | null;
  jiraBaseUrl: string | null;
  jiraEmail: string | null;
  jiraApiTokenPreview: string | null;
};

export type GitStatus = {
  isRepo: boolean;
  branch: string | null;
  files: { path: string; kind: string }[];
};

export const DEFAULT_APPROVAL_OPTIONS: ApprovalOption[] = [
  { id: "allow", label: "Allow", kind: "allow" },
  { id: "deny", label: "Deny", kind: "deny" },
];

export const APPROVAL_MODES: { id: ApprovalMode; label: string }[] = [
  { id: "ask", label: "Ask" },
  { id: "auto_edits", label: "Edits" },
  { id: "auto", label: "Auto" },
  { id: "full", label: "Full" },
];
