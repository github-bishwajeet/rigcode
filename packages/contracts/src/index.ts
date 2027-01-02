import { z } from "zod";
import type { ForgeRemote, IssueLink, MultiRepoWorkspace, PrStack } from "./wave-git.js";
import { type HostServiceStatus, PushPlatform, type RemoteEnvironment } from "./wave-remote.js";
import type {
  BrowserPreviewSession,
  DeviceTarget,
  DictationState,
  ThreadGroup,
  WorkflowDefinition,
} from "./wave-workspace.js";

export const ApprovalMode = z.enum(["ask", "auto_edits", "auto", "full"]);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

export * from "./approval-modes.js";
export * from "./crash.js";
export * from "./registry-agents.js";
export * from "./wave-agents.js";
export * from "./wave-git.js";
export * from "./wave-remote.js";
export * from "./wave-workspace.js";

export const ThreadStatus = z.enum(["idle", "running"]);
export type ThreadStatus = z.infer<typeof ThreadStatus>;

// ---------- Providers ----------

export const ProviderId = z.enum([
  "claude",
  "codex",
  "gemini",
  "opencode",
  "cursor",
  "pi",
  "kiro",
  "fx",
  "grok",
  "muse",
  "agy",
]);
export type ProviderId = z.infer<typeof ProviderId>;

export type ProviderCapabilities = {
  /** "per-tool": the agent asks before each action. "none": only read-only or auto. */
  approvals: "per-tool" | "none";
  resume: boolean;
};

export type ModelOption = { id: string; label: string };

/** Rig can write this API token into the agent's local settings (Manage → Update token). */
export type ProviderTokenUpdate = {
  /** Short label for the dialog, e.g. "Bedrock API key". */
  label: string;
  /** Env key stored in the agent's settings file. */
  envKey: string;
};

/** What Rig knows about one agent on this machine. */
export type ProviderStatus = {
  id: ProviderId;
  name: string;
  /** Rig has an adapter for it in this version. */
  supported: boolean;
  installed: boolean;
  version: string | null;
  /** null = unknown (can't be checked without starting a session). */
  signedIn: boolean | null;
  /** True when a thread can be started with this provider right now. */
  ready: boolean;
  /** Human-readable reason when not ready, or extra info. */
  detail: string | null;
  /** Command or step that fixes the problem. */
  fix: string | null;
  /** When set, Manage can update this token in the agent's settings. */
  tokenUpdate: ProviderTokenUpdate | null;
  /** Terminal command to sign out, when the agent supports it. */
  logout: string | null;
  /** Terminal command that signs the agent in (again), when it's installed. */
  signIn: string | null;
  capabilities: ProviderCapabilities;
  /** Suggested models; any other id can still be typed in. Empty = unknown. */
  models: ModelOption[];
};

export const ApprovalOption = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.enum(["allow", "deny"]),
  /** Applies beyond this request (the agent's "allow always"); never picked automatically. */
  persistent: z.boolean().optional(),
});
export type ApprovalOption = z.infer<typeof ApprovalOption>;

// ---------- Images ----------

export const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/svg+xml",
] as const;
export const MAX_IMAGES = 8;
/** Per image, after base64 decoding. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** An image as the composer sends it. */
export const ImageUpload = z.object({
  name: z.string().max(200),
  mediaType: z.enum(IMAGE_TYPES),
  /** Base64, no data: prefix. */
  data: z.string().max(Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4),
});
export type ImageUpload = z.infer<typeof ImageUpload>;

/**
 * Documents the composer can attach, by extension: PDFs, Office and OpenDocument files, and plain
 * text. An allowlist, so programs, app packages (APK, IPA), disk images and archives are refused.
 * The server also checks each file's first bytes (files.ts), so a renamed binary is refused too.
 */
export const DOCUMENT_TYPES = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  json: "application/json",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  log: "text/plain",
} as const;
export type DocumentExt = keyof typeof DOCUMENT_TYPES;
export const DOCUMENT_EXTS = Object.keys(DOCUMENT_TYPES) as DocumentExt[];
export const MAX_FILES = 8;
/** Per document, after base64 decoding. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** The allowed extension of a file name, lower case, or null. */
export function documentExt(name: string): DocumentExt | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext && ext in DOCUMENT_TYPES ? (ext as DocumentExt) : null;
}

/** A document as the composer sends it. */
export const FileUpload = z.object({
  name: z
    .string()
    .min(1)
    .max(200)
    .refine((name) => documentExt(name) !== null, "That kind of file can't be attached"),
  /** Base64, no data: prefix. */
  data: z.string().max(Math.ceil((MAX_FILE_BYTES * 4) / 3) + 4),
});
export type FileUpload = z.infer<typeof FileUpload>;

/** A stored document, as messages reference it. */
export const FileRef = z.object({
  id: z.string(),
  name: z.string(),
  size: z.number().int().nonnegative(),
});
export type FileRef = z.infer<typeof FileRef>;

/** A stored image, as messages reference it. */
export const ImageRef = z.object({
  id: z.string(),
  name: z.string(),
  mediaType: z.enum(IMAGE_TYPES),
});
export type ImageRef = z.infer<typeof ImageRef>;

// ---------- Secrets vault ----------

/** A secret's env-var style name, what agents use it by (CLOUDFLARE_API_TOKEN). */
export const SecretName = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);
/** Every project on this computer, or only these. */
export const SecretScope = z.union([z.literal("all"), z.array(z.string().max(200)).max(500)]);
export type SecretScope = z.infer<typeof SecretScope>;
export const SecretSource = z.enum(["chat", "settings", "agent"]);
export type SecretSource = z.infer<typeof SecretSource>;
export type VaultBackend = "keychain" | "dpapi" | "file";

/** A saved secret named in a message (its value was replaced by `$NAME`). */
export const SecretRef = z.object({ id: z.string(), name: z.string(), service: z.string() });
export type SecretRef = z.infer<typeof SecretRef>;

/** A secret as Settings lists it: never its value. */
export type SecretInfo = {
  id: string;
  name: string;
  service: string;
  note: string;
  scope: SecretScope;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  source: SecretSource;
  /** How long the value is, in characters. */
  length: number;
};

/** Result of `secrets.list`. */
export type SecretsList = {
  secrets: SecretInfo[];
  /** Where the vault's key is kept (null: not created yet and not known). */
  backend: VaultBackend | null;
  /** One line for Settings about how the vault is stored. */
  storage: string;
  /** Set when the vault exists but couldn't be opened. */
  error: string | null;
  /** Only this computer's own window may see or copy values. */
  canReveal: boolean;
};

export const ApprovalKind = z.enum(["command", "file", "permission", "question", "other"]);
export type ApprovalKind = z.infer<typeof ApprovalKind>;

/** Used when an agent doesn't offer its own choices (Claude). */
export const DEFAULT_APPROVAL_OPTIONS: ApprovalOption[] = [
  { id: "allow", label: "Allow", kind: "allow" },
  { id: "deny", label: "Deny", kind: "deny" },
];

// ---------- Git ----------

export type GitFile = {
  /** Repo-relative path. */
  path: string;
  /** Previous path for renames. */
  origPath?: string;
  /** Porcelain status letters for the index and the working tree ("." = unchanged). */
  index: string;
  worktree: string;
  kind: "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";
};

export type GitStatus = {
  isRepo: boolean;
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** False in a fresh repo with no commits yet. */
  hasCommits: boolean;
  /** A merge was started and not yet committed or aborted. */
  merging: boolean;
  files: GitFile[];
  /** For a thread with its own worktree: how its branch compares with the branch it started from. */
  worktree?: { branch: string; base: string | null; ahead: number; behind: number } | null;
};

/** The repository's GitHub remote, when `origin` points at GitHub. */
export type GitHubRepo = { owner: string; repo: string; url: string };

/** The rig-code GitHub App: signed in or not, and whether commits made in Rig credit it. */
export type GitHubAppStatus = {
  slug: string;
  connected: boolean;
  /** The GitHub account signed in to the app. */
  login: string | null;
  /** Commits made in Rig get a "Co-authored-by: rig-code[bot]" line. */
  credit: boolean;
  /** Where to install the app on more repos or organizations. */
  installUrl: string;
  /** A device sign-in in progress: enter `userCode` at `url`. */
  pending: { userCode: string; url: string; expiresAt: number; error: string | null } | null;
};

/** A pull request that asks one of the signed-in accounts for a review. */
export type ReviewRequest = {
  /** account:owner/repo#number */
  id: string;
  /** The gh account that was asked. */
  account: string;
  /** owner/repo */
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string | null;
  draft: boolean;
  updatedAt: number;
  /** A Rig project whose GitHub remote is this repo, for an AI review with the code at hand. */
  projectId: string | null;
};

export type ReviewRequestsResult = {
  /** Accounts that were checked. */
  accounts: string[];
  requests: ReviewRequest[];
  /** Accounts the check failed for, with why. */
  errors: string[];
  /** Folder for AI reviews of repos that aren't a Rig project. */
  reviewsDir: string;
};

/** Work the cloud computer did while this one was away, waiting to be brought back. */
export type CloudWork = {
  /** Branch with the cloud's commits: on the project's GitHub repo (before Rig 0.6.87), or a
   * name inside the bundle the cloud left in the private rig-cloud repo. */
  branch: string;
  /** Commit the cloud started from (the snapshot of this computer's files). */
  base: string;
  /** Files changed since then. */
  files: string[];
  /** Threads that got new messages in the cloud. */
  threads: number;
  at: number;
  /** The commits came as a bundle (Rig 0.6.87 and later). */
  bundle?: boolean;
};

/** One project's place on the cloud computer. */
export type CloudProject = {
  projectId: string;
  lastSyncAt: number | null;
  lastSyncError: string | null;
  /** Cloud work not brought back yet. */
  pendingWork: CloudWork | null;
  /** Why this project can't be worked on in the cloud (null: it can). */
  unavailable: string | null;
};

/** The cloud computer: one GitHub Codespace on the user's account that holds every project. */
export type CloudComputer = {
  account: string;
  codespace: string;
  /** Codespace state from GitHub: Available, Shutdown, Starting, … (null: couldn't ask). */
  state: string | null;
  webUrl: string | null;
  setupAt: number;
  /** Agents whose sign-in the cloud computer has, by name. */
  signIns: string[];
  /** Sign-ins that couldn't be carried over, in plain words. */
  signInProblems: string[];
};

export type CloudSettings = {
  /** Minutes with no agent working and no phone connected before the cloud computer stops. */
  idleMinutes: number;
  /** Phone: switch to the cloud computer by itself when this computer is offline. */
  autoSwitch: boolean;
  /** Set the cloud computer up by itself once a phone is paired. */
  autoSetup: boolean;
};

export type CloudStatus = {
  ghInstalled: boolean;
  /** Signed-in gh accounts and whether they can create codespaces. */
  accounts: { login: string; codespaceScope: boolean }[];
  settings: CloudSettings;
  computer: CloudComputer | null;
  projects: CloudProject[];
  /** This Rig server is itself running in a cloud computer. */
  isCloud: boolean;
  /** Setup in progress: what it's doing now. */
  progress: string | null;
  /** Why the last setup failed. */
  error: string | null;
  /** A phone has been paired with this computer. */
  phonePaired: boolean;
};

/**
 * What a phone saves to reach (and wake) the cloud computer. Never a GitHub token: the phone wakes
 * the codespace by opening it on GitHub, where the person is signed in.
 */
export type CloudPhoneComputer = {
  /** "all": the one cloud computer for every project (older Rigs had one per project). */
  projectId: string;
  name: string;
  relay: { room: string; secret: string };
  codespace: string;
  account: string;
  /** Switch to it by itself when the computer is offline. */
  autoSwitch: boolean;
};

/** An account gh is signed in to on this computer. */
export type GitHubAccount = { login: string; active: boolean; ok: boolean; scopes?: string[] };

/** The GitHub window's first look: accounts, and whether the project is on GitHub yet. */
/** A repo the GitHub window can switch to. */
export type GitHubRepoChoice = GitHubRepo & {
  private: boolean;
  /** The signed-in account that can see it. */
  account: string;
  /** One of this project's own remotes. */
  project: boolean;
  pushedAt: string | null;
  description: string | null;
};

export type GitHubSetup = {
  ghInstalled: boolean;
  /** The repo is one picked in the GitHub window, not this project's own. */
  switched?: boolean;
  /** Signed-in accounts, gh's active one first. */
  accounts: GitHubAccount[];
  /** The account Rig uses for this repo (or would publish as). */
  account: string | null;
  /** The account was picked by hand (or found by trying), not just guessed. */
  picked: boolean;
  repo: GitHubRepo | null;
  gitRepo: boolean;
  hasCommits: boolean;
  /** Repo name to suggest when publishing: the folder name. */
  suggestedName: string;
};

/** Pull request of the current branch, as `gh` reports it. */
export type PullRequest = {
  number: number;
  url: string;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  base: string;
  /** CI checks: counts by outcome. */
  checks: { passed: number; failed: number; pending: number };
  review: "approved" | "changes_requested" | "review_required" | null;
};

/**
 * GitHub state of a branch. `gh` is the GitHub CLI: without it (or signed out) Rig can still push,
 * and opens the "new pull request" page in the browser instead of creating it.
 */
export type GitHubStatus = {
  repo: GitHubRepo | null;
  gh: "ready" | "missing" | "signed-out";
  branch: string | null;
  /** The repo's default branch (e.g. main), when known. */
  defaultBranch: string | null;
  pr: PullRequest | null;
};

export type TerminalInfo = { id: string; cwd: string; shell: string; pid: number };

/** A pull request in the GitHub housekeeping modal. */
export type GitHubPrItem = {
  number: number;
  title: string;
  url: string;
  author: string | null;
  draft: boolean;
  updatedAt: string;
  head: string;
  base: string;
  /** Head branch lives in a fork; Rig can't delete it. */
  crossRepo: boolean;
  mergeable: "mergeable" | "conflicting" | "unknown";
  /** GitHub's merge state, e.g. clean, blocked, behind, dirty, unstable, draft. */
  mergeState: string;
  checks: "success" | "failure" | "pending" | null;
  review: "approved" | "changes_requested" | "review_required" | null;
  /** Merge methods for this one (Bitbucket sets them per target branch); else the repo's. */
  mergeMethods?: GitHubMergeMethod[];
};

/** A branch on origin that no open pull request uses. */
export type GitHubBranchItem = {
  name: string;
  lastCommitAt: string | null;
  /** GitHub login of the last commit's author. */
  author: string | null;
  pr: {
    number: number;
    title: string;
    url: string;
    state: "merged" | "closed";
    author: string | null;
    at: string | null;
  } | null;
};

export type GitHubMergeMethod = "merge" | "squash" | "rebase" | "fast_forward";

/** Code hosts the pull request window works with. */
export type HostedForge = "github" | "gitlab" | "bitbucket";

/**
 * Pull requests and leftover branches of the project's GitHub, GitLab or Bitbucket repo, sorted
 * for cleanup. GitLab merge requests use the same shape (number = iid).
 */
export type GitHubOverview = {
  forge: HostedForge;
  repo: GitHubRepo;
  /** Signed-in gh user. */
  viewer: string;
  defaultBranch: string | null;
  /** Whether the viewer may delete branches and merge (write access or more). */
  canWrite: boolean;
  mergeMethods: GitHubMergeMethod[];
  /** GitHub deletes head branches on merge by itself. */
  deleteBranchOnMerge: boolean;
  staleDays: number;
  oldBranchDays: number;
  /** Open, recently updated. */
  open: GitHubPrItem[];
  /** Open, no update for staleDays. */
  stale: GitHubPrItem[];
  /** Branches whose pull request was merged. */
  merged: GitHubBranchItem[];
  /** Branches whose pull request was closed without merging. */
  closed: GitHubBranchItem[];
  /** Branches with no pull request and no commit for oldBranchDays. */
  old: GitHubBranchItem[];
  /** More than 100 branches or open PRs: only the most recent are listed. */
  truncated: boolean;
};

/** A preview deployment link a bot (Cloudflare, Vercel, Coolify…) posted on a pull request. */
export type PrPreviewLink = { url: string; label: string };

/** Preview links of one pull request, and those of the PRs in other repos it links to. */
export type PrPreviews = {
  number: number;
  links: PrPreviewLink[];
  linked: {
    repo: string;
    number: number;
    url: string;
    title: string;
    /** Looks like the backend for this one ("Goes with backend PR …", a *-backend repo). */
    backend: boolean;
    links: PrPreviewLink[];
  }[];
};

export type GitHubBranchDeleteResult = {
  deleted: string[];
  failed: { branch: string; error: string }[];
};

export type GitHubPrActionResult = { number: number; branchDeleted: boolean };

export type TrackerKind = "linear" | "jira";
/** Where a status sits on the board, whatever the team called it. */
export type TrackerStatusGroup = "backlog" | "todo" | "in_progress" | "done" | "canceled";
/**
 * A status an issue is in or can move to. For Jira, `id` of a status offered as a move is the
 * transition id that leads there.
 */
export type TrackerStatus = {
  id: string;
  name: string;
  group: TrackerStatusGroup;
  color: string | null;
};
export type TrackerIssue = {
  /** Linear issue id, or the Jira key. */
  id: string;
  key: string;
  title: string;
  url: string;
  status: TrackerStatus;
  priority: string | null;
  updatedAt: string | null;
  /** Linear team or Jira project. */
  project: string | null;
};
/** Someone issues can be assigned to. */
export type TrackerPerson = { id: string; name: string; me: boolean; image: string | null };
/** Issues assigned to someone (you by default) that aren't finished, plus ones finished recently. */
export type TrackerBoard = {
  tracker: TrackerKind;
  viewer: string | null;
  /** Whose issues these are: a person's id, or "none" for unassigned ones. */
  assignee?: string;
  /** People to pick from, you first. */
  people?: TrackerPerson[];
  issues: TrackerIssue[];
  recentDoneDays: number;
};

export type GitPushResult = { branch: string; remote: string };
export type CreatePrResult = { url: string; created: boolean };

export type GitDiff = { path: string; diff: string; binary: boolean; truncated: boolean };
export type GitCommitResult = { sha: string; summary: string };
export type GitMergeResult = { into: string; commits: number; sha: string };
export type GitUpdateResult = { from: string; commits: number; conflicts: string[] };

// ---------- Entities ----------

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  createdAt: z.number(),
});
export type Project = z.infer<typeof Project>;

/** Window for the Usage page (matches T3-style ranges). */
export const UsageRange = z.enum(["24h", "7d", "30d", "90d"]);
export type UsageRange = z.infer<typeof UsageRange>;

export const UsageDay = z.object({
  /** Local calendar day `YYYY-MM-DD`. */
  day: z.string(),
  costUsd: z.number(),
  tokens: z.number().int(),
});
export type UsageDay = z.infer<typeof UsageDay>;

export const UsageModelRow = z.object({
  /** Model id, or null when the thread had no model set. */
  model: z.string().nullable(),
  costUsd: z.number(),
  tokens: z.number().int(),
});
export type UsageModelRow = z.infer<typeof UsageModelRow>;

export const UsageProviderRow = z.object({
  provider: ProviderId,
  costUsd: z.number(),
  tokens: z.number().int(),
  models: z.array(UsageModelRow),
});
export type UsageProviderRow = z.infer<typeof UsageProviderRow>;

/** Aggregated spend/tokens across all Rig threads for a time window. */
// ---------- Local models and Activity ----------

/** An Ollama model name such as `qwen3:8b`. */
export const LocalModelName = z
  .string()
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?$/);

export interface LocalCatalogModel {
  /** Ollama tag, e.g. `qwen3:8b`. */
  id: string;
  name: string;
  /** Who made it. */
  maker: string;
  /** One line on what it's good at. */
  blurb: string;
  /** Download size in bytes (approximate until installed). */
  sizeBytes: number;
  /** Memory it needs to run comfortably, in bytes. */
  memoryBytes: number;
  /** Highlighted as a good first pick for this machine. */
  recommended?: boolean;
  license: string;
  /** Model page on ollama.com. */
  url: string;
}

export interface LocalInstalledModel {
  id: string;
  sizeBytes: number;
  /** Loaded in memory right now. */
  loadedBytes: number | null;
  inCatalog: boolean;
}

export interface LocalModelsStatus {
  runtime: {
    installed: boolean;
    running: boolean;
    version: string | null;
    /** How Rig would install it, or null when it can't do it here. */
    installCommand: string | null;
    downloadUrl: string;
  };
  catalog: LocalCatalogModel[];
  installed: LocalInstalledModel[];
  /** Model downloads in flight. */
  pulling: { id: string; completed: number; total: number; status: string }[];
  disk: { freeBytes: number; totalBytes: number; modelsBytes: number };
  memoryBytes: number;
  /** Agents that can use these models in Rig. */
  agents: { opencode: boolean };
}

export interface ActivityApp {
  /** Display name (app bundle name or process name). */
  name: string;
  /** Root process ids to signal when quitting. */
  pids: number[];
  processes: number;
  cpu: number;
  memoryBytes: number;
  /** Can't be quit from Rig (system process, another user, or Rig itself). */
  protected: boolean;
  /** Path of the main executable, for the tooltip. */
  path: string;
}

export interface ActivitySuggestion {
  id: string;
  level: "info" | "warning";
  title: string;
  detail: string;
  action:
    | { kind: "quit"; label: string; pids: number[]; name: string }
    | { kind: "unload"; label: string; model: string }
    | { kind: "cleanup"; label: string }
    | null;
}

/** Where a Clean up item comes from. */
export type CleanupGroup =
  | "rig"
  | "projects"
  | "caches"
  | "apps"
  | "installers"
  | "docker"
  | "emulators"
  | "agents"
  | "trash"
  | "models"
  /** Big files of any kind, listed so you can decide; never selected for you. */
  | "files";

export type CleanupFileKind =
  | "video"
  | "image"
  | "audio"
  | "archive"
  | "disk-image"
  | "document"
  | "data"
  | "other";

/** Something on disk that Clean up can remove to free space. */
export interface CleanupItem {
  id: string;
  group: CleanupGroup;
  title: string;
  /** What it is and what happens after removing it. */
  detail: string;
  /** Folders it covers, for the tooltip. */
  paths: string[];
  bytes: number;
  /** Safe to remove without a second thought; selected by default. */
  safe: boolean;
  /** Last time it was used or changed, when known. */
  lastUsedAt: number | null;
  /** Why it can't be removed right now (an agent is working there, say), or null. */
  blocked: string | null;
  /** Removing moves it to the Trash instead of deleting it. */
  trash?: boolean;
  /** What a file in "files" is. */
  kind?: CleanupFileKind;
}

export interface CleanupScan {
  at: number;
  platform: string;
  disk: { freeBytes: number; totalBytes: number };
  items: CleanupItem[];
}

export interface CleanupResult {
  freedBytes: number;
  removed: string[];
  failed: { id: string; error: string }[];
  scan: CleanupScan;
}

export interface SystemStats {
  at: number;
  platform: string;
  cpu: { percent: number; cores: number; model: string; load: number[] };
  memory: { totalBytes: number; usedBytes: number; swapUsedBytes: number; swapTotalBytes: number };
  disk: { freeBytes: number; totalBytes: number };
  apps: ActivityApp[];
  suggestions: ActivitySuggestion[];
}

export const UsageSummary = z.object({
  range: UsageRange,
  since: z.number(),
  until: z.number(),
  costUsd: z.number(),
  tokens: z.number().int(),
  /** Turns that reported any cost or tokens in the window. */
  turns: z.number().int(),
  days: z.array(UsageDay),
  providers: z.array(UsageProviderRow),
});
export type UsageSummary = z.infer<typeof UsageSummary>;

/** Tools Rig can scan for projects/threads on this machine. */
export const SyncSource = z.enum(["claude", "codex", "cursor", "t3", "opencode", "gemini"]);
export type SyncSource = z.infer<typeof SyncSource>;

export type SyncSourceStatus = {
  id: SyncSource;
  available: boolean;
  count: number;
  error?: string;
};

/** A chat or project discovered outside Rig. */
export type ExternalSession = {
  /** Stable UI key: source + session + cwd. */
  id: string;
  source: SyncSource;
  /** Rig provider used when importing. */
  provider: ProviderId;
  sessionId: string | null;
  cwd: string;
  title: string;
  preview: string | null;
  updatedAt: number;
  pathExists: boolean;
  alreadyImported: boolean;
};

export type SyncListResult = {
  sessions: ExternalSession[];
  sources: SyncSourceStatus[];
};

export type SyncImportResult = {
  projectsAdded: number;
  threadsAdded: number;
  skipped: number;
  errors: string[];
};

export const Thread = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  provider: ProviderId,
  /** null = the provider's default model. */
  model: z.string().nullable(),
  /** Isolated Git worktree the agent works in, or null to work in the project folder. */
  worktree: z
    .object({ path: z.string(), branch: z.string(), baseBranch: z.string().nullable() })
    .nullable(),
  /** When the thread was archived (hidden from the list), or null. */
  archivedAt: z.number().nullable(),
  /**
   * Parent thread when this was created via `thread.handoff` (or a future subagent spawn).
   * null for top-level threads.
   */
  parentThreadId: z.string().nullable(),
  sessionId: z.string().nullable(),
  mode: ApprovalMode,
  status: ThreadStatus,
  lastSeq: z.number(),
  /** Lifetime estimated spend for this thread (USD). */
  costUsd: z.number().default(0),
  /** Lifetime token count (input + output) for this thread. */
  tokens: z.number().int().default(0),
  /** Ask the agent to read and write less without thinking less (see the token saver). */
  saveTokens: z.boolean().default(false),
  /**
   * Background tasks (commands, agents) the agent left running after its reply; absent when
   * none. Live state, not saved: it's gone when Rig restarts, as the tasks are.
   */
  background: z.number().int().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type Thread = z.infer<typeof Thread>;

// ---------- Persisted thread events (append-only, ordered by seq) ----------

export const TurnUsage = z.object({
  input: z.number().int(),
  output: z.number().int(),
  cacheRead: z.number().int(),
  cacheWrite: z.number().int(),
});
export type TurnUsage = z.infer<typeof TurnUsage>;

export const EventBody = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("user.message"),
    text: z.string(),
    /** The phone's id for the message, so one re-sent after a dropped connection isn't run twice. */
    clientId: z.string().optional(),
    /** Pictures sent with the message; served at /__rig/attachments/<id>. */
    images: z.array(ImageRef).optional(),
    /** Documents sent with the message, saved where the agent can read them. */
    files: z.array(FileRef).optional(),
    /** Secrets Rig took out of the message and saved; the text has `$NAME` in their place. */
    secrets: z.array(SecretRef).optional(),
  }),
  z.object({ type: z.literal("turn.started") }),
  z.object({
    type: z.literal("session.init"),
    sessionId: z.string(),
    model: z.string(),
    /** Slash commands the agent offers (Claude's built-ins, skills and custom commands). */
    commands: z.array(z.string()).optional(),
  }),
  z.object({ type: z.literal("assistant.text"), text: z.string() }),
  z.object({
    type: z.literal("tool.call"),
    toolUseId: z.string(),
    name: z.string(),
    input: z.unknown(),
  }),
  /** The agent's current todo list or plan; each update replaces the last. */
  z.object({
    type: z.literal("plan.updated"),
    steps: z.array(
      z.object({ text: z.string(), status: z.enum(["pending", "in_progress", "completed"]) }),
    ),
  }),
  z.object({
    type: z.literal("tool.result"),
    toolUseId: z.string(),
    isError: z.boolean(),
    content: z.string(),
  }),
  z.object({
    type: z.literal("approval.requested"),
    approvalId: z.string(),
    toolName: z.string(),
    input: z.unknown(),
    // Added for multi-provider; absent on events stored by Rig 0.1.
    kind: ApprovalKind.optional(),
    title: z.string().optional(),
    options: z.array(ApprovalOption).optional(),
    /** Reaches Rig's private files or saved sign-ins: always asked, never "always allow". */
    sensitive: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("approval.resolved"),
    approvalId: z.string(),
    decision: z.enum(["allow", "deny"]),
    optionId: z.string().optional(),
  }),
  /** Non-fatal information for the user, e.g. "started a new session". */
  z.object({
    type: z.literal("notice"),
    level: z.enum(["info", "warning"]),
    text: z.string(),
    /** Secrets this notice is about (saved from the message): links to Settings → Secrets. */
    secrets: z.array(SecretRef).optional(),
  }),
  z.object({ type: z.literal("reasoning.text"), text: z.string() }),
  z.object({
    type: z.literal("turn.completed"),
    outcome: z.enum(["success", "error", "interrupted"]),
    message: z.string().optional(),
    /**
     * Session-cumulative estimated spend (USD) when the agent reports that way (Claude);
     * otherwise the cost of this turn. The store converts to a lifetime thread total.
     */
    costUsd: z.number().optional(),
    /**
     * Session-cumulative input+output tokens when the agent reports that way;
     * otherwise this turn's tokens.
     */
    tokens: z.number().int().optional(),
    durationMs: z.number().optional(),
    /** Estimated spend of this turn alone (USD), at the agent's list prices. */
    turnCostUsd: z.number().optional(),
    /** Tokens this turn used, by kind. Cache reads are cheap re-reads of the conversation. */
    usage: TurnUsage.optional(),
    /** How full the conversation is after this turn, in tokens, and the model's limit. */
    contextTokens: z.number().int().optional(),
    contextWindow: z.number().int().optional(),
    /** "subscription": a plan covers it, so the cost is only what the API would charge. */
    billing: z.enum(["subscription", "api"]).optional(),
    /** The agent's own id for the end of this turn, for branching a thread from here. */
    turnRef: z.string().optional(),
  }),
]);
export type EventBody = z.infer<typeof EventBody>;

export type ThreadSearchHit = { threadId: string; seq: number; snippet: string };

export type ThreadEvent = EventBody & { seq: number; threadId: string; createdAt: number };

// ---------- Apps (the right-hand rail and its catalog) ----------

export const AppId = z.enum([
  "github",
  "gitlab",
  "bitbucket",
  "linear",
  "jira",
  "slack",
  "sentry",
  "posthog",
  "figma",
  "notion",
  "google-drive",
  "google-calendar",
]);
export type AppId = z.infer<typeof AppId>;

/** A sign-in field, or a field of an action's form. */
export type AppField = {
  key: string;
  label: string;
  placeholder?: string;
  /** Shown as dots; never sent back to the UI once saved. */
  secret?: boolean;
  optional?: boolean;
  /** "textarea" for long text, "datetime" for a date and time. */
  kind?: "text" | "textarea" | "datetime";
  /** A default value for action forms. */
  value?: string;
  help?: string;
};

export type AppAction = {
  id: string;
  label: string;
  /** Asks before doing it, with this text. */
  confirm?: string;
  destructive?: boolean;
  /** A small form filled in first. */
  fields?: AppField[];
};

export type AppView = {
  id: string;
  label: string;
  /** Shows a search box; the query goes to the app. */
  searchable?: boolean;
  placeholder?: string;
  /** Actions for the whole list, such as "New event". */
  actions?: AppAction[];
  /** Nested list: opened from an item of another view with that item's id as parent. */
  nested?: boolean;
};

export type AppCatalogEntry = {
  id: AppId;
  label: string;
  description: string;
  category: "Code" | "Issues" | "Chat" | "Errors" | "Analytics" | "Design" | "Docs" | "Calendar";
  /** builtin: GitHub, Linear, Jira and Slack, set up where they always were. */
  auth: "token" | "oauth" | "builtin";
  fields: AppField[];
  /** Where to get a token. */
  helpUrl?: string;
  /** Something to know before connecting, shown on the app's page. */
  note?: string;
  views: AppView[];
  added: boolean;
  connected: boolean;
  /** Who it's signed in as, when known. */
  account?: string | null;
};

export type AppsState = { apps: AppCatalogEntry[] };

export type AppItem = {
  id: string;
  title: string;
  subtitle?: string;
  /** Small facts shown after the subtitle (project, count, time). */
  meta?: string[];
  url?: string;
  badge?: { text: string; tone?: "neutral" | "good" | "warn" | "bad" };
  /** Actions that apply to this item. */
  actions?: AppAction[];
  /** A nested view this item opens (its id), such as a file's comments. */
  opens?: { view: string; label: string };
  /** "Ask agent" writes it out with apps.context. */
  context?: boolean;
};

export type AppViewResult = { items: AppItem[]; note?: string };

export type AppActionResult = {
  message: string;
  /** The changed item, to replace in the list. */
  item?: AppItem;
  /** The item is gone from the list. */
  removed?: boolean;
  /** Opens this in the browser (a new doc). */
  url?: string;
};

// ---------- Client -> Server commands ----------

/** owner/repo of a GitHub repo, as sent by the GitHub window. */
const GitHubRepoRef = z.object({
  owner: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
  repo: z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/),
});

export const Command = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("project.add"),
    path: z.string().min(1),
    /** Create the folder if it doesn't exist (localhost / paste-a-name flow). */
    create: z.boolean().optional(),
  }),
  z.object({ type: z.literal("project.remove"), projectId: z.string() }),
  z.object({
    type: z.literal("project.rename"),
    projectId: z.string(),
    name: z
      .string()
      .max(200)
      .refine((t) => t.trim().length > 0, "Name can't be empty"),
  }),
  /** Opens the project folder in Finder (macOS) / the system file manager. Returns { ok: true }. */
  z.object({ type: z.literal("project.reveal"), projectId: z.string() }),
  /** Opens any local file or folder in Finder / the system file manager. Returns { ok: true }. */
  z.object({ type: z.literal("path.reveal"), path: z.string().min(1) }),
  z.object({
    type: z.literal("thread.create"),
    projectId: z.string(),
    provider: ProviderId.optional(),
    model: z.string().nullable().optional(),
    saveTokens: z.boolean().optional(),
  }),
  /** Turns the thread's own worktree on or off. Only before the first message. */
  z.object({ type: z.literal("thread.setWorktree"), threadId: z.string(), enabled: z.boolean() }),
  /** Only allowed before the thread's first message (sessions aren't portable between agents). */
  z.object({ type: z.literal("thread.setProvider"), threadId: z.string(), provider: ProviderId }),
  z.object({
    type: z.literal("thread.setModel"),
    threadId: z.string(),
    model: z.string().nullable(),
  }),
  // Git commands run in the thread's worktree when `threadId` has one, else in the project folder.
  z.object({
    type: z.literal("git.status"),
    projectId: z.string(),
    threadId: z.string().optional(),
  }),
  z.object({
    type: z.literal("git.diff"),
    projectId: z.string(),
    threadId: z.string().optional(),
    path: z.string().min(1),
  }),
  /** GitHub remote, `gh` availability and the branch's pull request. */
  z.object({
    type: z.literal("git.github"),
    projectId: z.string(),
    threadId: z.string().optional(),
  }),
  /** The cloud computer (one GitHub Codespace for all projects), for when this computer is off. */
  z.object({ type: z.literal("cloud.status") }),
  z.object({ type: z.literal("cloud.setup"), projectId: z.string().optional() }),
  z.object({ type: z.literal("cloud.remove"), projectId: z.string().optional() }),
  /** Uploads the snapshot now (one project, or all). */
  z.object({ type: z.literal("cloud.sync"), projectId: z.string().optional() }),
  /** Carries the agents' sign-ins over again (and asks for the Keychain again after a Deny). */
  z.object({ type: z.literal("cloud.signIns") }),
  z.object({ type: z.literal("cloud.wake"), projectId: z.string().optional() }),
  z.object({ type: z.literal("cloud.stop"), projectId: z.string().optional() }),
  /** Brings the cloud's work back: apply it to the files here, or leave it on its branch. */
  z.object({
    type: z.literal("cloud.bringBack"),
    projectId: z.string(),
    apply: z.boolean(),
  }),
  z.object({
    type: z.literal("cloud.settings"),
    idleMinutes: z.number().int().min(5).max(240).optional(),
    autoSwitch: z.boolean().optional(),
    autoSetup: z.boolean().optional(),
  }),
  /**
   * Relay keys and wake details of every cloud computer: for a paired phone, or for the desktop
   * window's environment menu (`desktop`, which doesn't count as a phone being paired).
   */
  z.object({ type: z.literal("cloud.phoneComputers"), desktop: z.boolean().optional() }),
  /** Signed-in GitHub accounts and whether the project is on GitHub. */
  /** Repos the signed-in GitHub accounts can see, the project's own first. */
  z.object({
    type: z.literal("github.repos"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Only this signed-in account's repos. */
    account: z.string().min(1).max(100).optional(),
  }),
  /** Open pull requests that ask one of the signed-in GitHub accounts for a review. */
  z.object({ type: z.literal("github.reviewRequests") }),
  /** Open issues of the project's GitHub repo (or the one picked in the GitHub window). */
  z.object({
    type: z.literal("github.issues"),
    projectId: z.string(),
    threadId: z.string().optional(),
    repo: GitHubRepoRef.optional(),
  }),
  z.object({
    type: z.literal("github.setup"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
  }),
  /** Which gh account to use for the project's GitHub repo (null: choose by itself). */
  z.object({
    type: z.literal("github.setAccount"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
    login: z.string().min(1).max(100).nullable(),
  }),
  /** Creates a GitHub repo for the project as one of the signed-in accounts. */
  z.object({
    type: z.literal("github.publish"),
    projectId: z.string(),
    account: z.string().min(1).max(100),
    name: z.string().min(1).max(100),
    private: z.boolean(),
  }),
  /** The repo's open pull requests and leftover branches, sorted for cleanup. */
  z.object({
    type: z.literal("github.overview"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
    forge: z.enum(["github", "gitlab", "bitbucket"]).optional(),
  }),
  /** Preview deployment links of these pull requests (read from bot comments and deployments). */
  z.object({
    type: z.literal("github.previews"),
    projectId: z.string(),
    threadId: z.string().optional(),
    repo: GitHubRepoRef.optional(),
    numbers: z.array(z.number().int().positive()).min(1).max(60),
  }),
  /** Deletes branches on origin (never the default branch). */
  z.object({
    type: z.literal("github.deleteBranches"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
    forge: z.enum(["github", "gitlab", "bitbucket"]).optional(),
    branches: z.array(z.string().min(1).max(255)).min(1).max(100),
  }),
  /** Closes a pull request, optionally deleting its branch on origin. */
  z.object({
    type: z.literal("github.closePr"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
    forge: z.enum(["github", "gitlab", "bitbucket"]).optional(),
    number: z.number().int().positive(),
    deleteBranch: z.boolean(),
  }),
  /** Merges a pull request on GitHub, optionally deleting its branch on origin. */
  z.object({
    type: z.literal("github.mergePr"),
    projectId: z.string(),
    threadId: z.string().optional(),
    /** Another GitHub repo than the project's own, picked in the GitHub window. */
    repo: GitHubRepoRef.optional(),
    forge: z.enum(["github", "gitlab", "bitbucket"]).optional(),
    number: z.number().int().positive(),
    method: z.enum(["merge", "squash", "rebase", "fast_forward"]),
    deleteBranch: z.boolean(),
  }),
  /** Pushes the current branch to origin, setting it as upstream. */
  z.object({
    type: z.literal("git.push"),
    projectId: z.string(),
    threadId: z.string().optional(),
  }),
  /** Opens a pull request for the current branch (pushing it first), or returns the compare URL. */
  z.object({
    type: z.literal("git.createPr"),
    projectId: z.string(),
    threadId: z.string().optional(),
    title: z.string().min(1).max(256),
    body: z.string().max(60_000),
    base: z.string().min(1).max(255),
    draft: z.boolean(),
  }),
  /** Opens (or reattaches to) the thread's terminal; returns its scrollback. */
  z.object({
    type: z.literal("terminal.open"),
    projectId: z.string(),
    threadId: z.string().optional(),
    cols: z.number().int().min(2).max(1000),
    rows: z.number().int().min(1).max(500),
  }),
  z.object({ type: z.literal("terminal.input"), id: z.string(), data: z.string().max(1_000_000) }),
  z.object({
    type: z.literal("terminal.resize"),
    id: z.string(),
    cols: z.number().int().min(2).max(1000),
    rows: z.number().int().min(1).max(500),
  }),
  z.object({ type: z.literal("terminal.close"), id: z.string() }),
  /** Commits the listed changed files, or every change when `paths` is empty. Never pushes. */
  z.object({
    type: z.literal("git.commit"),
    projectId: z.string(),
    threadId: z.string().optional(),
    message: z.string().min(1).max(10_000),
    paths: z.array(z.string().min(1)).max(5_000),
  }),
  /** Merges a worktree thread's branch into its base branch, in the project folder. */
  z.object({ type: z.literal("git.mergeIntoBase"), threadId: z.string() }),
  /** Merges the base branch into a worktree thread's branch. Conflicts stay in the worktree. */
  z.object({ type: z.literal("git.updateFromBase"), threadId: z.string() }),
  z.object({
    type: z.literal("git.abortMerge"),
    projectId: z.string(),
    threadId: z.string().optional(),
  }),
  /** Re-detects installed agents. Returns ProviderStatus[]. */
  z.object({
    type: z.literal("providers.list"),
    refresh: z.boolean().optional(),
    /** The user asked to check again: forget sign-in failures seen in turns. */
    recheck: z.boolean().optional(),
  }),
  /**
   * Runs an allowlisted install/upgrade or sign-in command for an agent inside Rig
   * (with live progress). Sign-in opens the browser and waits. Returns { ok: true } or throws.
   */
  z.object({ type: z.literal("providers.install"), providerId: ProviderId }),
  /**
   * Opens macOS Terminal and runs this agent's allowlisted fix (or logout) command.
   * Returns { ok: true } or throws. Prefer this over copying when the desktop bridge is missing.
   */
  z.object({
    type: z.literal("providers.runInTerminal"),
    providerId: ProviderId,
    /**
     * Defaults to the agent's `fix` command; `logout` for Manage → Sign out, `signIn` to sign in
     * (again) whatever detection says.
     */
    which: z.enum(["fix", "logout", "signIn"]).optional(),
  }),
  /** Writes an API token into the agent's local settings (e.g. Bedrock bearer in Claude). */
  z.object({
    type: z.literal("providers.updateToken"),
    providerId: ProviderId,
    token: z.string().min(1).max(16_384),
  }),
  /** Clears a stored API token from the agent's local settings. */
  z.object({
    type: z.literal("providers.revokeToken"),
    providerId: ProviderId,
  }),
  /** Reads the stored API token for Manage → Update key. Returns { token: string | null }. */
  z.object({
    type: z.literal("providers.readToken"),
    providerId: ProviderId,
  }),
  /** Checks the tools Rig itself needs (Git). Returns SystemCheck[]. */
  z.object({ type: z.literal("system.check") }),
  /** Local models (Ollama): runtime state, catalog and installed models. Returns LocalModelsStatus. */
  z.object({ type: z.literal("local.status") }),
  /** Installs the Ollama runtime (Homebrew on macOS, winget on Windows). */
  z.object({ type: z.literal("local.installRuntime") }),
  /** Downloads a catalog model. Progress arrives as `local.progress`. */
  z.object({ type: z.literal("local.pull"), model: LocalModelName }),
  z.object({ type: z.literal("local.cancel"), model: LocalModelName }),
  z.object({ type: z.literal("local.delete"), model: LocalModelName }),
  /** Frees the memory a loaded model holds without deleting it. */
  z.object({ type: z.literal("local.unload"), model: LocalModelName }),
  /** CPU, memory, disk and the busiest apps. Returns SystemStats. */
  z.object({ type: z.literal("system.stats") }),
  /** Quits apps from Activity. Only the user's own, unprotected processes. */
  z.object({
    type: z.literal("system.quit"),
    pids: z.array(z.number().int().positive()).min(1).max(64),
    force: z.boolean().optional(),
  }),
  /** Finds space that can be freed: stale worktrees, build output, caches. Returns CleanupScan. */
  z.object({ type: z.literal("cleanup.scan") }),
  /** Removes items from the last scan by id. Returns CleanupResult. */
  z.object({
    type: z.literal("cleanup.run"),
    ids: z.array(z.string().min(1).max(300)).min(1).max(500),
  }),
  /** Aggregated cost/token usage across threads. Returns UsageSummary. */
  z.object({
    type: z.literal("usage.summary"),
    range: UsageRange,
  }),
  /** Lists chats/projects from Claude, Codex, Cursor, T3, OpenCode, Gemini on this machine. */
  z.object({
    type: z.literal("sync.list"),
    sources: z.array(SyncSource).optional(),
  }),
  /** Adds selected foreign sessions as Rig projects/threads (resume-ready when sessionId is set). */
  z.object({
    type: z.literal("sync.import"),
    items: z
      .array(
        z.object({
          source: SyncSource,
          provider: ProviderId,
          cwd: z.string().min(1),
          sessionId: z.string().nullable(),
          title: z.string().max(200).optional(),
        }),
      )
      .min(1),
  }),
  z.object({ type: z.literal("thread.delete"), threadId: z.string() }),
  z.object({ type: z.literal("thread.setSaveTokens"), threadId: z.string(), on: z.boolean() }),
  /**
   * A new thread that continues the agent's own session from the end of the turn holding `seq`.
   * The agent forks its session, so nothing is re-sent.
   */
  z.object({ type: z.literal("thread.branch"), threadId: z.string(), seq: z.number().int() }),
  /**
   * For a conversation grown large: the agent writes a short handoff summary, and a new thread
   * on the same agent starts from it, so later messages stop re-reading everything.
   */
  z.object({ type: z.literal("thread.freshStart"), threadId: z.string() }),
  z.object({
    type: z.literal("thread.rename"),
    threadId: z.string(),
    title: z
      .string()
      .max(200)
      .refine((t) => t.trim().length > 0, "Title can't be empty"),
  }),
  z.object({ type: z.literal("thread.setArchived"), threadId: z.string(), archived: z.boolean() }),
  /** Finds threads whose messages contain the text. Returns ThreadSearchHit[]. */
  z.object({ type: z.literal("thread.search"), query: z.string().min(1).max(200) }),
  z.object({ type: z.literal("thread.setMode"), threadId: z.string(), mode: ApprovalMode }),
  z.object({ type: z.literal("thread.history"), threadId: z.string(), afterSeq: z.number() }),
  /**
   * Mid-thread handoff (Wave 2): create a new thread on `toProvider` in the same project,
   * linked via `parentThreadId`. Optional `summary` is seeded as a user message. Returns
   * ThreadHandoffResult (`implemented: true`).
   */
  z.object({
    type: z.literal("thread.handoff"),
    threadId: z.string(),
    toProvider: ProviderId,
    summary: z.string().max(20_000).optional(),
  }),
  /**
   * List child threads of `threadId` (Wave 2 subagents). Returns SubagentsListResult
   * (`implemented: true` when `parent_thread_id` is stored).
   */
  z.object({ type: z.literal("subagents.list"), threadId: z.string() }),
  z.object({
    type: z.literal("turn.send"),
    threadId: z.string(),
    text: z.string(),
    images: z.array(ImageUpload).max(MAX_IMAGES).optional(),
    files: z.array(FileUpload).max(MAX_FILES).optional(),
    /** Sending the same id again (after a dropped connection) does nothing. */
    clientId: z.string().max(80).optional(),
  }),
  /** Files in the project (or the thread's worktree) matching `query`, best first, for @-mentions. */
  z.object({
    type: z.literal("project.files"),
    projectId: z.string(),
    threadId: z.string().optional(),
    query: z.string(),
  }),
  z.object({ type: z.literal("turn.interrupt"), threadId: z.string() }),
  z.object({
    type: z.literal("approval.respond"),
    threadId: z.string(),
    approvalId: z.string(),
    decision: z.enum(["allow", "deny"]),
    /** Which of the offered options was picked. Defaults to the first option of that kind. */
    optionId: z.string().optional(),
  }),
  /** Mobile pairing: status for Settings / QR. Secrets only returned to loopback clients. */
  z.object({ type: z.literal("pairing.status") }),
  /** The phone checks the computer is still answering; replies null. */
  z.object({ type: z.literal("ping") }),
  /** An unexpected error in the window or phone app, for the opt-in crash reports. */
  z.object({
    type: z.literal("crash.report"),
    source: z.enum(["window", "phone"]),
    message: z.string().max(2000),
    stack: z.string().max(8000).optional(),
    version: z.string().max(40).optional(),
  }),
  /** Whether this computer may send crash reports (asked once, like usage counts). */
  z.object({ type: z.literal("crashReports.set"), on: z.boolean() }),
  z.object({ type: z.literal("githubApp.status") }),
  /** Starts signing in to the rig-code app; the answer has the code to enter on GitHub. */
  z.object({ type: z.literal("githubApp.connect") }),
  z.object({ type: z.literal("githubApp.disconnect") }),
  z.object({ type: z.literal("githubApp.setCredit"), on: z.boolean() }),
  z.object({ type: z.literal("pairing.setEnabled"), enabled: z.boolean() }),
  z.object({ type: z.literal("pairing.rotateToken") }),
  /**
   * An image the UI would load from `/__rig/attachments/…` or `/__rig/local-file?…`, sent over
   * the socket instead (phones on the relay can't reach the Mac's HTTP server).
   */
  z.object({ type: z.literal("media.get"), url: z.string().max(4096) }),
  /** Reach this Mac through the Rig relay when the phone is away from its Wi‑Fi. */
  z.object({ type: z.literal("pairing.setRelay"), enabled: z.boolean() }),
  /** Keep this Mac awake while plugged in, so phones on the relay can reach it any time. */
  z.object({ type: z.literal("pairing.setKeepAwake"), keepAwake: z.boolean() }),
  /** Rig account (Clerk): status / link after Google or GitHub sign-in / unlink. */
  z.object({ type: z.literal("account.status") }),
  z.object({
    type: z.literal("account.link"),
    /** The signed-in session's JWT. The server links the user it was issued to, nobody else. */
    clerkJwt: z.string().min(1).max(8000),
    /** Ignored (older windows sent it); the verified JWT decides. */
    userId: z.string().optional(),
    email: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    imageUrl: z.string().nullable().optional(),
    provider: z.string().nullable().optional(),
  }),
  z.object({ type: z.literal("account.unlink") }),
  /**
   * Account management via Clerk Backend API.
   * `clerkJwt` is optional: desktop Google/GitHub handoff JWTs expire quickly; the local server
   * falls back to the account already linked on this Mac.
   */
  z.object({ type: z.literal("account.sessions"), clerkJwt: z.string().optional() }),
  z.object({
    type: z.literal("account.revokeSession"),
    clerkJwt: z.string().optional(),
    sessionId: z.string().min(1),
  }),
  z.object({
    type: z.literal("account.updateProfile"),
    clerkJwt: z.string().optional(),
    firstName: z.string(),
    lastName: z.string(),
  }),
  z.object({
    type: z.literal("account.setPassword"),
    clerkJwt: z.string().optional(),
    password: z.string().min(8),
    signOutOfOtherSessions: z.boolean().optional(),
  }),
  z.object({ type: z.literal("account.delete"), clerkJwt: z.string().optional() }),
  /** Local Rig HTTP host status (this process; LaunchAgent install is separate). */
  z.object({ type: z.literal("host.service"), refresh: z.boolean().optional() }),
  /** Local + Tailscale + LAN + optional configured/detected relay environments. */
  z.object({ type: z.literal("environment.list"), refresh: z.boolean().optional() }),
  /**
   * Relay discovery status — `~/.rigcode/relay.json` and/or Tailscale Funnel/Serve.
   * Hosted Rig Connect is still TODO (unavailable when neither is present).
   */
  z.object({ type: z.literal("relay.status"), refresh: z.boolean().optional() }),
  /**
   * Refresh relay discovery (does not create a hosted Connect URL).
   * Honors existing config / Tailscale Funnel; otherwise returns unavailable.
   */
  z.object({
    type: z.literal("relay.register"),
    label: z.string().max(200).optional(),
  }),
  /**
   * Always-on Rig daemon status — probes user LaunchAgent on macOS; soft-fail elsewhere.
   * Does not install or load anything.
   */
  z.object({ type: z.literal("host.daemon"), refresh: z.boolean().optional() }),
  /** Preview LaunchAgent plist / systemd unit text — never writes or loads. */
  z.object({ type: z.literal("host.daemon.generate") }),
  /**
   * Write user LaunchAgent + optional `launchctl load`.
   * Requires `confirm: true`. Never force-installs; tests should mock load.
   */
  z.object({
    type: z.literal("host.daemon.install"),
    /** Must be true — refuses otherwise (safety gate). */
    confirm: z.boolean(),
    /**
     * When false, write the plist only (skip `launchctl load`).
     * Defaults to true when confirm is true.
     */
    load: z.boolean().optional(),
  }),
  /** List locally registered mobile push devices (no APNs/FCM). */
  z.object({ type: z.literal("push.status"), refresh: z.boolean().optional() }),
  /** Register / upsert a device push token — persisted locally only. */
  z.object({
    type: z.literal("push.register"),
    platform: PushPlatform,
    token: z.string().min(1).max(4096),
  }),
  /** Remove a previously registered push device. */
  z.object({
    type: z.literal("push.unregister"),
    deviceId: z.string().min(1).max(128),
  }),
  /** Local would-send simulation — never calls Apple/Google. */
  z.object({
    type: z.literal("push.test"),
    title: z.string().max(200).optional(),
    body: z.string().max(2000).optional(),
  }),
  /** List persisted thread groups (Wave 4). */
  z.object({ type: z.literal("threadGroups.list"), refresh: z.boolean().optional() }),
  /** Create a named thread group. Unknown threadIds are skipped. */
  z.object({
    type: z.literal("threadGroups.create"),
    name: z.string().min(1).max(200),
    threadIds: z.array(z.string().min(1).max(128)).max(256).optional(),
  }),
  /** Update group name and/or membership / pop-out flag. Unknown threadIds are skipped. */
  z.object({
    type: z.literal("threadGroups.update"),
    id: z.string().min(1).max(128),
    name: z.string().min(1).max(200).optional(),
    threadIds: z.array(z.string().min(1).max(128)).max(256).optional(),
    /** Persist whether this group is shown in a detached desktop window. */
    poppedOut: z.boolean().optional(),
  }),
  /** Delete a thread group (membership rows cascade). */
  z.object({
    type: z.literal("threadGroups.delete"),
    id: z.string().min(1).max(128),
  }),
  /**
   * Wave 4: record a thread / group pop-out (sets group `poppedOut` when `groupId` is set).
   * Desktop opens a BrowserWindow via IPC; browser soft-fails in the UI. Returns ThreadPopOutResult.
   * At least one of `threadId` / `groupId` is required.
   */
  z
    .object({
      type: z.literal("thread.popOut"),
      threadId: z.string().min(1).max(128).optional(),
      groupId: z.string().min(1).max(128).optional(),
    })
    .refine((c) => Boolean(c.threadId || c.groupId), {
      message: "threadId or groupId is required",
    }),
  /** Wave 4: open / track a browser preview session — returns BrowserPreviewResult. */
  z.object({
    type: z.literal("browser.preview"),
    /** Preview URL; defaults to last known or http://127.0.0.1:3000. */
    url: z.string().max(2048).optional(),
    /** Optional thread that requested the preview (stored on the session). */
    threadId: z.string().min(1).max(128).optional(),
  }),
  /** Wave 4: iOS Simulator + Android device targets — returns DevicesListResult. */
  z.object({ type: z.literal("devices.list"), refresh: z.boolean().optional() }),
  /** Wave 4: workflow catalog (built-ins / workflows.json) — returns WorkflowsListResult. */
  z.object({ type: z.literal("workflows.list"), refresh: z.boolean().optional() }),
  /** Wave 4: honest dictation status (unavailable/idle; never fake listening). */
  z.object({ type: z.literal("dictation.status") }),
  /** Wave 5: detect forge remotes (GitHub / GitLab / Bitbucket / other) — returns ForgeListResult. */
  z.object({
    type: z.literal("forge.list"),
    projectId: z.string().optional(),
    refresh: z.boolean().optional(),
  }),
  /** Wave 5: issues via GitHub `gh` → Linear GraphQL → thin Jira stub — returns IssuesListResult. */
  z.object({
    type: z.literal("issues.list"),
    projectId: z.string().optional(),
    query: z.string().max(200).optional(),
  }),
  /** Issues assigned to you in Linear or Jira — returns TrackerBoard. */
  z.object({
    type: z.literal("tracker.board"),
    tracker: z.enum(["linear", "jira"]),
    /** Whose issues: a person's id from `people`, "none" for unassigned; you when left out. */
    assignee: z
      .string()
      .regex(/^[A-Za-z0-9:_-]{1,128}$/)
      .optional(),
  }),
  /** Statuses an issue can move to — returns TrackerStatus[]. */
  z.object({
    type: z.literal("tracker.statuses"),
    tracker: z.enum(["linear", "jira"]),
    issueId: z.string().min(1).max(200),
  }),
  /** Moves an issue to a status (Jira: a transition id) — returns the updated TrackerIssue. */
  z.object({
    type: z.literal("tracker.setStatus"),
    tracker: z.enum(["linear", "jira"]),
    issueId: z.string().min(1).max(200),
    statusId: z.string().min(1).max(200),
  }),
  /** Wave 5: Linear / Jira credential status (Settings → Integrations). Secrets masked. */
  z.object({ type: z.literal("issues.status") }),
  /** Rig's reviewed skills, and which are on for all projects and for this project. */
  z.object({ type: z.literal("skills.list"), projectId: z.string().optional() }),
  /**
   * Every skill the agent can use in this project (its own and the user's), for `$` in the
   * composer. Returns AvailableSkillInfo[].
   */
  z.object({
    type: z.literal("skills.available"),
    projectId: z.string(),
    threadId: z.string().optional(),
  }),
  /** Turns one skill on or off, for all projects or just one. Returns SkillsResult. */
  z.object({
    type: z.literal("skills.set"),
    skillId: z.string().regex(/^[a-z0-9-]{1,64}$/),
    on: z.boolean(),
    /** Set: this project only (saved in the repo). Left out: all projects on this computer. */
    projectId: z.string().optional(),
  }),
  /** Brings a project's skills up to the versions in this Rig. Returns SkillsResult. */
  z.object({ type: z.literal("skills.update"), projectId: z.string() }),
  /** Tech news and the status of the platforms developers use (cached for a few minutes). */
  z.object({
    type: z.literal("news.get"),
    refresh: z.boolean().optional(),
    /** Platform ids to check; the popular ones when left out. */
    platforms: z
      .array(z.string().regex(/^[a-z0-9-]{1,40}$/))
      .max(200)
      .optional(),
  }),
  /** Upcoming events near the user (Luma), in one category or all. */
  z.object({
    type: z.literal("events.get"),
    category: z
      .string()
      .regex(/^[a-z-]{1,30}$/)
      .optional(),
    /** The device's location, when the user allowed it; else this computer's internet address. */
    near: z
      .object({
        lat: z.number().min(-90).max(90),
        lon: z.number().min(-180).max(180),
      })
      .nullable()
      .optional(),
    refresh: z.boolean().optional(),
  }),
  /** Slack: whether it's connected, and as whom. */
  z.object({ type: z.literal("slack.status") }),
  /** Saves the user's Slack token after Slack accepts it. */
  z.object({ type: z.literal("slack.connect"), token: z.string().min(10).max(500) }),
  z.object({ type: z.literal("slack.disconnect") }),
  /** Channels, private channels, group DMs and DMs the user is in. */
  z.object({ type: z.literal("slack.channels") }),
  /** Latest messages of a channel, or the replies of one thread in it. */
  z.object({
    type: z.literal("slack.history"),
    channel: z.string().regex(/^[A-Z0-9]{2,32}$/),
    threadTs: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.object({ type: z.literal("slack.search"), query: z.string().min(1).max(500) }),
  /** A Slack file or its thumbnail, fetched with the user's token (images, PDFs, text…). */
  z.object({ type: z.literal("slack.file"), url: z.string().url().max(2000) }),
  /** Where the user was @mentioned in the last two weeks, and whether they answered. */
  z.object({ type: z.literal("slack.mentions"), refresh: z.boolean().optional() }),
  /** Posts as the user, in a channel or as a reply in a thread. */
  z.object({
    type: z.literal("slack.post"),
    channel: z.string().regex(/^[A-Z0-9]{2,32}$/),
    text: z.string().min(1).max(40_000),
    threadTs: z
      .string()
      .regex(/^\d+\.\d+$/)
      .optional(),
  }),
  /**
   * Wave 5: save Linear / Jira credentials to ~/.rigcode/issue-trackers.json.
   * Pass null or "" to clear a field; omit to leave unchanged.
   */
  z.object({
    type: z.literal("issues.configure"),
    linearApiKey: z.string().max(500).nullable().optional(),
    jiraBaseUrl: z.string().max(500).nullable().optional(),
    jiraEmail: z.string().max(320).nullable().optional(),
    jiraApiToken: z.string().max(500).nullable().optional(),
    bitbucketUser: z.string().max(320).nullable().optional(),
    bitbucketApiToken: z.string().max(500).nullable().optional(),
  }),
  /** Wave 5: heuristic PR stacks from open GitHub PRs (base→head) — returns PrStackListResult. */
  z.object({
    type: z.literal("prStack.list"),
    projectId: z.string().optional(),
    threadId: z.string().optional(),
  }),
  /** Wave 5: multi-repo workspace from Rig open projects — returns ReposListResult. */
  z.object({ type: z.literal("repos.list"), refresh: z.boolean().optional() }),
  /**
   * Detect issue / chat / forge integrations on this Mac (gh, apps, saved keys).
   * Used by the empty-thread icon strip. Returns IntegrationsDetectResult.
   */
  /** The vault's secrets, without values. Returns SecretsList. */
  z.object({ type: z.literal("secrets.list") }),
  /** One secret's value. Only this computer's own window may ask. Returns { value }. */
  z.object({ type: z.literal("secrets.reveal"), id: z.string().max(200) }),
  /** Saves a secret. Returns SecretInfo (an existing entry when the value is already saved). */
  z.object({
    type: z.literal("secrets.create"),
    name: SecretName,
    service: z.string().max(60),
    note: z.string().max(500).optional(),
    value: z.string().min(1).max(64_000),
    scope: SecretScope.optional(),
  }),
  /** Changes a secret; omitted fields stay. Returns SecretInfo. */
  z.object({
    type: z.literal("secrets.update"),
    id: z.string().max(200),
    name: SecretName.optional(),
    service: z.string().max(60).optional(),
    note: z.string().max(500).optional(),
    value: z.string().min(1).max(64_000).optional(),
    scope: SecretScope.optional(),
  }),
  z.object({ type: z.literal("secrets.delete"), id: z.string().max(200) }),
  z.object({
    type: z.literal("integrations.detect"),
    projectId: z.string().optional(),
    refresh: z.boolean().optional(),
  }),
  /** The Apps catalog: every app, whether it's added and connected. Returns AppsState. */
  z.object({ type: z.literal("apps.list") }),
  /** Adds an app, checking and saving its sign-in fields first (token apps). */
  z.object({
    type: z.literal("apps.add"),
    app: AppId,
    fields: z
      .record(z.string().max(60), z.string().max(4000))
      .refine((o) => Object.keys(o).length <= 20, "Too many fields")
      .optional(),
  }),
  z.object({ type: z.literal("apps.remove"), app: AppId }),
  /** Google apps: opens Google's sign-in in the browser; resolves once it's done. */
  z.object({ type: z.literal("apps.signIn"), app: AppId }),
  /** One list of an app (Sentry issues, upcoming events…). Returns AppViewResult. */
  z.object({
    type: z.literal("apps.view"),
    app: AppId,
    view: z.string().min(1).max(40),
    query: z.string().max(200).optional(),
    /** The item a nested list belongs to (a Figma file's comments…). */
    parent: z.string().max(500).optional(),
  }),
  /** An item written out for the agent (stack trace, doc text…). Returns { text }. */
  z.object({
    type: z.literal("apps.context"),
    app: AppId,
    id: z.string().min(1).max(500),
  }),
  /** Does something in the app (resolve an issue, toggle a flag…). Returns AppActionResult. */
  z.object({
    type: z.literal("apps.action"),
    app: AppId,
    action: z.string().min(1).max(40),
    /**
     * The item it's about. For a view action ("New event") it's absent, or in a nested list the
     * item the list belongs to (the file whose comments these are).
     */
    id: z.string().max(500).optional(),
    input: z
      .record(z.string().max(60), z.string().max(20_000))
      .refine((o) => Object.keys(o).length <= 20, "Too many fields")
      .optional(),
  }),
]);
export type Command = z.infer<typeof Command>;

export const ClientMessage = z.object({ id: z.string(), command: Command });
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------- Server -> Client messages ----------

export type ServerMessage =
  | {
      type: "snapshot";
      projects: Project[];
      threads: Thread[];
      providers: ProviderStatus[];
      server: ServerInfo;
    }
  | { type: "providers"; providers: ProviderStatus[] }
  /** Live progress while `providers.install` runs. */
  | {
      type: "providers.installProgress";
      providerId: ProviderId;
      status: "running" | "done" | "error";
      /** 0–100; omit or null while indeterminate. */
      percent?: number | null;
      /** Latest installer line for the UI. */
      line?: string;
      error?: string;
    }
  /** Live progress while a local model downloads. */
  | {
      type: "local.progress";
      model: string;
      status: "running" | "done" | "error" | "cancelled";
      completed: number;
      total: number;
      line?: string;
      error?: string;
    }
  /** Cloud computers changed (setup progress, state, work to bring back). */
  | { type: "cloud"; status: CloudStatus }
  /** Apps were added, removed or signed in: clients ask again with `apps.list`. */
  | { type: "apps.changed" }
  /** The vault changed: clients ask again with `secrets.list`. Never carries values. */
  | { type: "secrets.changed" }
  | { type: "project.upserted"; project: Project }
  | { type: "project.removed"; projectId: string }
  | { type: "thread.upserted"; thread: Thread }
  | { type: "thread.removed"; threadId: string }
  | { type: "event"; event: ThreadEvent }
  /** Streaming text; `reasoning` is the model's thinking, shown until the answer starts. */
  | { type: "delta"; threadId: string; text: string; reasoning?: boolean }
  | { type: "terminal.output"; id: string; data: string }
  /** `code` is null when Rig closed it. */
  | { type: "terminal.exit"; id: string; code: number | null }
  | { type: "ack"; id: string; ok: true; result?: unknown }
  | { type: "ack"; id: string; ok: false; error: string; code?: ErrorCode }
  /** Pushed when host status meaningfully changes (refresh / first observe). */
  | { type: "host.service.updated"; status: HostServiceStatus }
  /** Pushed when discovered environments change (e.g. Tailscale appears). */
  | { type: "environment.updated"; environments: RemoteEnvironment[] }
  /** Pushed after threadGroups.create / update / delete. */
  | { type: "threadGroups.updated"; groups: ThreadGroup[] }
  /** Pushed after `browser.preview` updates the in-memory session list. */
  | { type: "browser.preview.updated"; sessions: BrowserPreviewSession[] }
  /** TODO(Wave 4): push when device targets change (handler not wired). */
  | { type: "devices.updated"; devices: DeviceTarget[] }
  /** TODO(Wave 4): push when workflows change (handler not wired). */
  | { type: "workflows.updated"; workflows: WorkflowDefinition[] }
  /** TODO(Wave 4): push when dictation state changes (handler not wired). */
  | { type: "dictation.updated"; state: DictationState }
  /** TODO(Wave 5): push when forge remotes change (handler not wired). */
  | { type: "forge.updated"; forges: ForgeRemote[] }
  /** TODO(Wave 5): push when linked issues change (handler not wired). */
  | { type: "issues.updated"; issues: IssueLink[] }
  /** TODO(Wave 5): push when PR stacks change (handler not wired). */
  | { type: "prStack.updated"; stacks: PrStack[] }
  /** TODO(Wave 5): push when multi-repo workspaces change (handler not wired). */
  | { type: "repos.updated"; workspaces: MultiRepoWorkspace[] };

/** Machine-readable reason for a failed command, so the UI can offer a guided fix. */
export type ErrorCode = "folder-access";

/** A tool Rig needs on this machine, and how to get it when it's missing. */
export type SystemCheck = {
  id: "git";
  name: string;
  ok: boolean;
  detail: string;
  fix: string | null;
};

export type ServerInfo = {
  version: string;
  pid: number;
  dataDir: string;
  warnings: string[];
  /** Whether the server is accepting LAN clients (mobile pairing). */
  pairingEnabled?: boolean;
  /** Bound TCP port (for discovery). */
  port?: number;
};

/** Response of GET /__rig/server — tells the web UI where the WebSocket lives. */
export type ServerLocation = { wsUrl: string };

/** Result of `pairing.status` / enable / rotate. */
export type PairingStatus = {
  enabled: boolean;
  token?: string;
  port: number;
  hosts: string[];
  pairUrl?: string;
  bind: "loopback" | "lan";
  /** The relay for reaching this Mac away from its Wi‑Fi. Keys only go to paired clients. */
  relay?: {
    enabled: boolean;
    connected: boolean;
    /** Keeps this Mac from sleeping while plugged in (and always while an agent works). */
    keepAwake?: boolean;
    room?: string;
    secret?: string;
  };
  /** True when enable/disable needs a server restart to change the bind address. */
  restartRequired?: boolean;
};

/** Settings → Integrations: Linear / Jira credential status (secrets masked). */
export type IssueTrackersStatus = {
  implemented: true;
  linear: { configured: boolean; source: "settings" | "env" | "none"; hint: string };
  jira: { configured: boolean; source: "settings" | "env" | "none"; hint: string };
  bitbucket: { configured: boolean; source: "settings" | "env" | "none"; hint: string };
  linearApiKeyPreview: string | null;
  jiraBaseUrl: string | null;
  jiraEmail: string | null;
  jiraApiTokenPreview: string | null;
  /** Atlassian account email (API token) or Bitbucket username (app password). */
  bitbucketUser: string | null;
  bitbucketApiTokenPreview: string | null;
};

/** The News page: one headline. */
export type NewsItem = {
  id: string;
  /** Feed id: hn, lobsters, verge, ars, techcrunch. */
  source: string;
  title: string;
  url: string;
  /** Comments page (Hacker News, Lobsters). */
  discussion: string | null;
  points: number | null;
  comments: number | null;
  /** A picture for the headline: the feed's own, or the linked page's share picture. */
  image?: string | null;
  at: number;
};

/** Where the Events tab looks around. */
export type EventPlace = {
  lat: number;
  lon: number;
  city: string | null;
  region: string | null;
  country: string | null;
  /** The device's location (the user allowed it), or this computer's internet address. */
  from: "device" | "ip";
};

export type EventItem = {
  id: string;
  name: string;
  url: string;
  image: string | null;
  start: number;
  end: number | null;
  /** The event's own time zone (IANA). */
  timezone: string | null;
  online: boolean;
  venue: string | null;
  city: string | null;
  /** From the place looked around, when the event says where it is. */
  distanceKm: number | null;
  host: string | null;
  /** People going. */
  going: number | null;
  free: boolean | null;
  soldOut: boolean;
};

export type EventsResult = {
  at: number;
  category: string;
  categories: { id: string; name: string }[];
  place: EventPlace | null;
  events: EventItem[];
  error: string | null;
};

export type NewsSource = { id: string; name: string; ok: boolean; error: string | null };

export type PlatformIncident = {
  id: string;
  title: string;
  /** investigating, identified, monitoring, resolved, … as the status page says it. */
  status: string;
  impact: "none" | "maintenance" | "minor" | "major" | "critical";
  startedAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  url: string;
  /** The latest update's text. */
  update: string | null;
};

/** One platform's status page, read now. */
export type PlatformStatus = {
  id: string;
  name: string;
  url: string;
  group: "ai" | "dev" | "cloud" | "data" | "comms" | "work" | "commerce";
  /** The worst ongoing impact ("none" when all is well). */
  impact: PlatformIncident["impact"];
  summary: string;
  active: PlatformIncident[];
  /** Resolved in the last two days. */
  recent: PlatformIncident[];
  /** The status page couldn't be read. */
  error: string | null;
};

// ---------- Skills ----------

export type SkillCategory = "debugging" | "web" | "github" | "security" | "documents" | "building";

/** One skill in Rig's reviewed list (an Agent Skills folder with a SKILL.md). */
export type SkillInfo = {
  id: string;
  title: string;
  /** What it helps with, one line. */
  summary: string;
  category: SkillCategory;
  /** Who wrote it: "Anthropic", "Vercel", "OpenAI", "Superpowers". */
  publisher: string;
  /** The reviewed version on GitHub. */
  sourceUrl: string;
  license: string;
  /** Comes with scripts the agent may run. */
  scripts: boolean;
  /** Tools it expects on the computer, like "Python" or "gh". */
  needs: string[];
  /** Worth knowing before turning it on. */
  note?: string;
  /** On for all projects on this computer. */
  global: boolean;
  /** On for the project asked about (null: no project asked about). */
  project: boolean | null;
  /** The project has an older reviewed version than this Rig's. */
  projectOutdated?: boolean;
};

/** A skill the agent can use, as `$` in the composer lists it. */
export type AvailableSkillInfo = {
  name: string;
  description: string;
  /** In the project's folder, or the user's own (in their home folder). */
  scope: "project" | "personal";
};

export type SkillsResult = {
  skills: SkillInfo[];
  /** Things that went wrong putting skills in place, in plain words. */
  problems: string[];
};

export type NewsResult = {
  at: number;
  items: NewsItem[];
  sources: NewsSource[];
  /** The platforms asked for. */
  platforms: PlatformStatus[];
  /** Every platform Rig can watch. */
  catalog?: { id: string; name: string; group: PlatformStatus["group"]; popular: boolean }[];
  /** Watched when the user hasn't picked any. */
  defaults?: string[];
};

/** Settings → Integrations → Slack, and the Slack window in a thread. */
export type SlackStatus = {
  configured: boolean;
  team: string | null;
  user: string | null;
  /** Workspace URL, like https://acme.slack.com/. */
  url: string | null;
  tokenPreview: string | null;
  canSearch: boolean;
  canPost: boolean;
  /** The token has files:read, so attachments can be shown in Rig. */
  canReadFiles?: boolean;
  /** Opens Slack's "create app" page with Rig's manifest filled in. */
  manifestUrl?: string;
};

export type SlackChannel = {
  id: string;
  name: string;
  kind: "channel" | "private" | "group" | "dm";
  updated: number | null;
  /** Newest message in the last week (from search), or null when quiet. */
  lastActivity?: number | null;
  /** Newest message from someone else in the last week. */
  lastFromOthers?: number | null;
  /** Where the user last read it in Slack (ms), when known. Unread: lastFromOthers is later. */
  lastRead?: number | null;
  topic?: string | null;
  /** DMs: the other person's avatar and id. */
  image?: string | null;
  userId?: string | null;
};

export type SlackMessage = {
  ts: string;
  author: string;
  authorId?: string | null;
  authorImage?: string | null;
  text: string;
  at: number;
  replies: number;
  threadTs: string | null;
  link: string;
  reactions?: { name: string; count: number }[];
  /** Attachments. Their urls need the Slack token, so Rig fetches them with slack.file. */
  files?: SlackFileInfo[];
  /** Search results and mentions only. */
  channel?: string;
  channelName?: string;
  /** Mentions only: the user replied after it, or reacted to it. */
  answered?: boolean;
};

export type SlackFileInfo = {
  id: string;
  name: string;
  mimetype: string;
  /** Slack's short type, like "pdf" or "png". */
  filetype: string;
  size: number;
  /** The file itself (needs the token). */
  url: string | null;
  /** A small image of it: images, PDFs and videos have one. */
  thumb: string | null;
  /** The file's page in Slack. */
  permalink: string | null;
};

export type SlackHistory = {
  channel: string;
  messages: SlackMessage[];
  more: boolean;
  /** The signed-in user's Slack id. */
  me?: string;
};
export type SlackMentions = { me: string; messages: SlackMessage[] };
export type SlackSearchResult = { total: number; messages: SlackMessage[] };

/** Known third-party surfaces Rig can detect / connect for issue & chat context. */
export type IntegrationId =
  | "github"
  | "gitlab"
  | "bitbucket"
  | "linear"
  | "jira"
  | "slack"
  | "teams";

/**
 * `connected` — credentials / CLI auth ready to read data.
 * `detected` — app or CLI found on this Mac, but no API access yet.
 * `available` — Rig supports it; nothing found locally (shown as connectable).
 */
export type IntegrationPresence = "connected" | "detected" | "available";

export type DetectedIntegration = {
  id: IntegrationId;
  label: string;
  presence: IntegrationPresence;
  /** Short status for tooltips / empty-state captions. */
  detail: string;
  /** True when clicking can list issues / open a browse action. */
  canBrowse: boolean;
};

export type IntegrationsDetectResult = {
  implemented: true;
  integrations: DetectedIntegration[];
};

/** Linked Clerk account stored on this Mac (`~/.rigcode/account.json`). */
export type RigAccount = {
  userId: string;
  email: string | null;
  name: string | null;
  imageUrl: string | null;
  provider: string | null;
  updatedAt: number;
};

/** Result of `account.status` / `account.link`. */
export type AccountStatus = {
  clerkConfigured: boolean;
  account: RigAccount | null;
  /** Set after link when LAN bind must change so the phone can discover this Mac. */
  restartRequired?: boolean;
};

/** One Clerk session for Settings → Account → Devices. */
export type AccountDevice = {
  id: string;
  current: boolean;
  lastActiveAt: number;
  browserName: string | null;
  browserVersion: string | null;
  deviceType: string | null;
  isMobile: boolean;
  ipAddress: string | null;
  city: string | null;
  country: string | null;
};

export type AccountSessionsResult = {
  sessions: AccountDevice[];
  /** Whether this Clerk user already has a password. */
  passwordEnabled: boolean;
  firstName: string | null;
  lastName: string | null;
};

/** Public LAN discovery payload (`GET /__rig/discover`). */
export type DiscoverInfo = {
  app: string;
  version: string;
  port: number;
  name: string;
  /** Clerk user id linked on this Mac, if any. */
  accountUserId: string | null;
  accountEmail: string | null;
  pairingEnabled: boolean;
};

// ---------- Writing help (desktop) ----------

/**
 * Writing help: what the desktop app read around a text field in another app, sent to the server
 * so an agent writes what goes in it (apps/server/src/writer.ts).
 */
export const WriterRequest = z.object({
  provider: ProviderId.nullable(),
  model: z.string().nullable(),
  app: z.string().max(200),
  window: z.string().max(1000),
  url: z.string().max(4000),
  label: z.string().max(1000),
  placeholder: z.string().max(1000),
  /** What the field has in it now: empty, or the user's draft or notes. */
  value: z.string().max(50_000),
  /**
   * Text the user selected. In a field (`inField`): the part to rewrite, replaced by the answer.
   * Anywhere else: what to write a reply to, shown to copy.
   */
  selection: z.string().max(50_000).default(""),
  inField: z.boolean().default(true),
  /** On-screen text before the field and after it, in order. */
  before: z.string().max(50_000),
  after: z.string().max(10_000),
});
export type WriterRequest = z.infer<typeof WriterRequest>;

/** Settings → Writing help. Kept by the desktop app, in <data>/writer.json. */
export type WriterSettings = {
  enabled: boolean;
  provider: ProviderId | null;
  model: string | null;
};

/** Between the desktop app and its server, over the child process channel. */
export type WriterIpc =
  | { type: "writer.write"; id: number; request: WriterRequest }
  | { type: "writer.cancel"; id: number }
  | { type: "writer.result"; id: number; text?: string; provider?: ProviderId; error?: string };
