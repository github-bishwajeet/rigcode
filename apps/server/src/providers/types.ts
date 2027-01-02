import type {
  ApprovalKind,
  ApprovalMode,
  ApprovalOption,
  EventBody,
  ModelOption,
  ProviderCapabilities,
  ProviderId,
} from "@rigcode/contracts";

/** What a provider yields while running a turn. */
export type ProviderOutput =
  | { kind: "event"; body: EventBody }
  /** Live text as it streams. `reasoning` marks the model's thinking rather than its answer. */
  | { kind: "delta"; text: string; reasoning?: boolean }
  | { kind: "session"; sessionId: string; model: string; commands?: string[] };

export type ApprovalDecision = "allow" | "deny";

/** What an adapter asks the user. `options` defaults to Allow / Deny. */
export type ApprovalRequest = {
  toolName: string;
  input: unknown;
  kind?: ApprovalKind;
  title?: string;
  options?: ApprovalOption[];
  /**
   * Lets the user allow this kind of action for the rest of the thread. Requests with the same
   * key are then allowed without asking. Only used with the default Allow / Deny choices.
   */
  always?: { key: string; label: string };
  /**
   * Set by Rig's guardrails: what private file or folder this reaches. The person is always
   * asked, in every mode, and can't allow it for the rest of the thread.
   */
  sensitive?: string;
};

export type ApprovalAnswer = { decision: ApprovalDecision; optionId: string };

export type TurnInput = {
  cwd: string;
  prompt: string;
  /** Images sent with the message, saved on disk. Adapters that can't take images get the paths. */
  images: { path: string; mediaType: string }[];
  sessionId: string | null;
  /** null = provider default. */
  model: string | null;
  /** Adapters without per-tool approvals use this to pick read-only vs auto. */
  mode: ApprovalMode;
  /** Token saver on: add TOKEN_SAVER_INSTRUCTIONS the way this agent takes instructions. */
  saveTokens?: boolean;
  signal: AbortSignal;
  /**
   * No new message: read the reply the agent started by itself in session `sessionId` (see
   * ProviderAdapter.onFollowUp). `prompt` and `images` are ignored.
   */
  followUp?: boolean;
  requestApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalAnswer>;
};

/** Result of looking for the agent on this machine. */
export type Detection = {
  /** The agent can be used right now (installed, new enough, not known to be signed out). */
  ok: boolean;
  installed: boolean;
  version: string | null;
  signedIn: boolean | null;
  detail: string | null;
  fix: string | null;
  /** When set, the Agents Manage menu can update this token in local settings. */
  tokenUpdate?: { label: string; envKey: string } | null;
};

export interface ProviderAdapter {
  id: ProviderId | "fake";
  name: string;
  capabilities: ProviderCapabilities;
  /** Checks install + sign-in. Must not throw and must finish within a few seconds. */
  detect(): Promise<Detection>;
  /** Suggested models for the picker. Must not throw. */
  listModels?(): Promise<ModelOption[]>;
  /**
   * Calls the listener when the agent starts replying on its own, with no turn running (Claude
   * Code answering background work that just finished). Rig then runs a `followUp` turn.
   */
  onFollowUp?(listener: (sessionId: string) => void): void;
  /**
   * Calls the listener when the number of background tasks a session runs changes (commands or
   * agents the agent left running after its reply), so the thread can show it's still working.
   */
  onBackground?(listener: (sessionId: string, tasks: number) => void): void;
  /** Runs one turn. Must end by yielding a `turn.completed` event or throwing. */
  runTurn(input: TurnInput): AsyncIterable<ProviderOutput>;
  /**
   * Copies the agent's session up to the end of the turn `turnRef` names (from turn.completed)
   * and returns the new session's id, so a branch continues without re-sending the conversation.
   */
  fork?(input: { cwd: string; sessionId: string; turnRef: string }): Promise<string>;
  /** Stops any long-lived processes. */
  shutdown?(): Promise<void>;
}

/** For agents that can't take pictures directly: the prompt plus where the images are saved. */
export function promptWithImagePaths(input: Pick<TurnInput, "prompt" | "images">): string {
  if (!input.images.length) return input.prompt;
  const list = input.images.map((i) => `- ${i.path}`).join("\n");
  return `${input.prompt}\n\nAttached images (read them from disk):\n${list}`.trim();
}
