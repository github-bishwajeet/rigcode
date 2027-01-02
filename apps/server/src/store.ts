import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type {
  ApprovalMode,
  EventBody,
  Project,
  ProviderId,
  PushDevice,
  PushPlatform,
  Thread,
  ThreadEvent,
  ThreadGroup,
  ThreadStatus,
  UsageDay,
  UsageProviderRow,
  UsageRange,
  UsageSummary,
} from "@rigcode/contracts";

const MIGRATIONS: string[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE threads (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    provider TEXT NOT NULL,
    session_id TEXT,
    mode TEXT NOT NULL DEFAULT 'auto',
    status TEXT NOT NULL DEFAULT 'idle',
    last_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE(thread_id, seq)
  );
  `,
  // v2: multi-provider (provider column already existed; every old thread is Claude)
  `ALTER TABLE threads ADD COLUMN model TEXT;`,
  // v3: optional worktree per thread
  `ALTER TABLE threads ADD COLUMN worktree_path TEXT;
   ALTER TABLE threads ADD COLUMN worktree_branch TEXT;
   ALTER TABLE threads ADD COLUMN worktree_base TEXT;`,
  // v4: archived threads (hidden from the list, kept with their history)
  `ALTER TABLE threads ADD COLUMN archived_at INTEGER;`,
  // v5: lifetime token/cost totals (session_* track the agent's cumulative counters)
  `ALTER TABLE threads ADD COLUMN cost_usd REAL NOT NULL DEFAULT 0;
   ALTER TABLE threads ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE threads ADD COLUMN usage_session_id TEXT;
   ALTER TABLE threads ADD COLUMN usage_session_cost REAL NOT NULL DEFAULT 0;
   ALTER TABLE threads ADD COLUMN usage_session_tokens INTEGER NOT NULL DEFAULT 0;`,
  // v6: named thread groups (Wave 4 workspace OS)
  `CREATE TABLE thread_groups (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    popped_out INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE thread_group_members (
    group_id TEXT NOT NULL REFERENCES thread_groups(id) ON DELETE CASCADE,
    thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (group_id, thread_id)
  );
  CREATE INDEX thread_group_members_thread ON thread_group_members(thread_id);`,
  // v7: mid-thread handoff / subagents (Wave 2) — child threads point at a parent
  `ALTER TABLE threads ADD COLUMN parent_thread_id TEXT REFERENCES threads(id) ON DELETE SET NULL;
   CREATE INDEX threads_parent_thread_id ON threads(parent_thread_id);`,
  // v8: mobile push device registry (Wave 3) — local tokens only; no APNs/FCM
  `CREATE TABLE push_devices (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX push_devices_platform ON push_devices(platform);`,
  // v9: token saver per thread
  `ALTER TABLE threads ADD COLUMN save_tokens INTEGER NOT NULL DEFAULT 0;`,
];

type ThreadRow = {
  id: string;
  project_id: string;
  title: string;
  provider: string;
  model: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_base: string | null;
  archived_at: number | null;
  parent_thread_id: string | null;
  session_id: string | null;
  mode: string;
  status: string;
  last_seq: number;
  cost_usd: number | null;
  tokens: number | null;
  usage_session_id: string | null;
  usage_session_cost: number | null;
  usage_session_tokens: number | null;
  save_tokens: number | null;
  created_at: number;
  updated_at: number;
};

const toThread = (r: ThreadRow): Thread => ({
  id: r.id,
  projectId: r.project_id,
  title: r.title,
  provider: r.provider as ProviderId,
  model: r.model,
  worktree:
    r.worktree_path && r.worktree_branch
      ? { path: r.worktree_path, branch: r.worktree_branch, baseBranch: r.worktree_base }
      : null,
  archivedAt: r.archived_at,
  parentThreadId: r.parent_thread_id ?? null,
  sessionId: r.session_id,
  mode: r.mode as ApprovalMode,
  status: r.status as ThreadStatus,
  lastSeq: r.last_seq,
  costUsd: r.cost_usd ?? 0,
  tokens: r.tokens ?? 0,
  saveTokens: Boolean(r.save_tokens),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

/** A turn's own cost and tokens (input + output, like the totals), when the agent reported them. */
export function turnDelta(
  body: Pick<Extract<EventBody, { type: "turn.completed" }>, "turnCostUsd" | "usage">,
): { cost: number; tokens: number } | null {
  if (body.turnCostUsd === undefined && !body.usage) return null;
  return {
    cost: body.turnCostUsd ?? 0,
    tokens: body.usage ? body.usage.input + body.usage.output : 0,
  };
}

const toPushDevice = (r: {
  id: string;
  platform: string;
  token: string;
  createdAt: number;
  updatedAt: number;
}): PushDevice => ({
  id: r.id,
  platform: r.platform as PushPlatform,
  token: r.token,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

export const DEFAULT_TITLE = "New thread";

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    this.db = new DatabaseSync(file);
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    this.migrate();
  }

  /** Runs fn inside a transaction (node:sqlite has no transaction helper). */
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  private migrate() {
    const { user_version: current } = this.db.prepare("PRAGMA user_version").get() as {
      user_version: number;
    };
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.tx(() => {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
    // Threads that predate v5 still have $0 totals — fill from stored turn.completed events.
    this.backfillUsage();
  }

  /** Fill zeroed lifetime totals from event history (Claude costs are session-cumulative). */
  private backfillUsage() {
    const ids = this.db
      .prepare("SELECT id FROM threads WHERE COALESCE(cost_usd, 0) = 0 AND COALESCE(tokens, 0) = 0")
      .all() as { id: string }[];
    for (const { id } of ids) {
      const rows = this.db
        .prepare(
          "SELECT payload FROM events WHERE thread_id = ? AND type = 'turn.completed' ORDER BY seq",
        )
        .all(id) as { payload: string }[];
      if (!rows.length) continue;
      let totalCost = 0;
      let totalTok = 0;
      let sessionCost = 0;
      let sessionTok = 0;
      for (const row of rows) {
        const body = JSON.parse(row.payload) as { costUsd?: number; tokens?: number };
        const c = body.costUsd ?? 0;
        const tok = body.tokens ?? 0;
        // A drop means a new session started (cumulative counter reset).
        if (c + tok > 0 && c < sessionCost - 1e-9) {
          totalCost += sessionCost;
          totalTok += sessionTok;
          sessionCost = c;
          sessionTok = tok;
        } else {
          sessionCost = Math.max(sessionCost, c);
          sessionTok = Math.max(sessionTok, tok);
        }
      }
      totalCost += sessionCost;
      totalTok += sessionTok;
      if (!(totalCost > 0 || totalTok > 0)) continue;
      this.db
        .prepare(
          `UPDATE threads SET
            cost_usd = ?, tokens = ?,
            usage_session_id = session_id,
            usage_session_cost = ?, usage_session_tokens = ?
          WHERE id = ?`,
        )
        .run(totalCost, totalTok, sessionCost, sessionTok, id);
    }
  }

  close() {
    this.db.close();
  }

  // ----- projects -----

  listProjects(): Project[] {
    return this.db
      .prepare("SELECT id, name, path, created_at AS createdAt FROM projects ORDER BY created_at")
      .all() as Project[];
  }

  findProjectByPath(path: string): Project | undefined {
    return this.db
      .prepare("SELECT id, name, path, created_at AS createdAt FROM projects WHERE path = ?")
      .get(path) as Project | undefined;
  }

  getProject(id: string): Project | undefined {
    return this.db
      .prepare("SELECT id, name, path, created_at AS createdAt FROM projects WHERE id = ?")
      .get(id) as Project | undefined;
  }

  /** `id`: the cloud computer keeps each project's id from the computer it stands in for. */
  addProject(name: string, path: string, id: string = randomUUID()): Project {
    const p: Project = { id, name, path, createdAt: Date.now() };
    this.db
      .prepare("INSERT INTO projects (id, name, path, created_at) VALUES (?, ?, ?, ?)")
      .run(p.id, p.name, p.path, p.createdAt);
    return p;
  }

  removeProject(id: string) {
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  }

  renameProject(id: string, name: string): Project {
    this.db.prepare("UPDATE projects SET name = ? WHERE id = ?").run(name, id);
    const p = this.getProject(id);
    if (!p) throw new Error(`Project ${id} not found`);
    return p;
  }

  // ----- threads -----

  /** Background tasks by thread (see Thread.background). In memory only. */
  private background = new Map<string, number>();

  setBackground(threadId: string, tasks: number) {
    if (tasks > 0) this.background.set(threadId, tasks);
    else this.background.delete(threadId);
  }

  private live(t: Thread): Thread {
    const tasks = this.background.get(t.id);
    return tasks ? { ...t, background: tasks } : t;
  }

  listThreads(): Thread[] {
    return (
      this.db.prepare("SELECT * FROM threads ORDER BY updated_at DESC").all() as ThreadRow[]
    ).map((r) => this.live(toThread(r)));
  }

  getThread(id: string): Thread | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as
      | ThreadRow
      | undefined;
    return row ? this.live(toThread(row)) : undefined;
  }

  /** Any Rig thread that already resumed this foreign session id. */
  findThreadBySessionId(sessionId: string): Thread | undefined {
    const row = this.db
      .prepare("SELECT * FROM threads WHERE session_id = ? LIMIT 1")
      .get(sessionId) as ThreadRow | undefined;
    return row ? this.live(toThread(row)) : undefined;
  }

  /** All non-null session ids currently stored (for sync duplicate detection). */
  listSessionIds(): string[] {
    const rows = this.db
      .prepare("SELECT session_id AS sessionId FROM threads WHERE session_id IS NOT NULL")
      .all() as { sessionId: string }[];
    return rows.map((r) => r.sessionId);
  }

  createThread(
    projectId: string,
    provider: ProviderId = "claude",
    model: string | null = null,
    parentThreadId: string | null = null,
    saveTokens = false,
  ): Thread {
    const now = Date.now();
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO threads (id, project_id, title, provider, model, mode, parent_thread_id, save_tokens, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'auto', ?, ?, ?, ?)",
      )
      .run(
        id,
        projectId,
        DEFAULT_TITLE,
        provider,
        model,
        parentThreadId,
        saveTokens ? 1 : 0,
        now,
        now,
      );
    return this.getThread(id) as Thread;
  }

  /** Child threads created via handoff / subagent spawn (ordered oldest first). */
  listChildThreads(parentThreadId: string): Thread[] {
    return (
      this.db
        .prepare("SELECT * FROM threads WHERE parent_thread_id = ? ORDER BY created_at ASC, id ASC")
        .all(parentThreadId) as ThreadRow[]
    ).map((r) => this.live(toThread(r)));
  }

  updateThread(
    id: string,
    patch: Partial<
      Pick<
        Thread,
        | "title"
        | "sessionId"
        | "mode"
        | "status"
        | "model"
        | "provider"
        | "archivedAt"
        | "saveTokens"
      >
    >,
    /** Moves the thread to the top of the list. Off for edits that aren't activity (rename, archive). */
    touch = true,
  ): Thread {
    const cols: Record<string, string> = {
      archivedAt: "archived_at",
      title: "title",
      provider: "provider",
      model: "model",
      sessionId: "session_id",
      mode: "mode",
      status: "status",
      saveTokens: "save_tokens",
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      sets.push(`${cols[k]} = ?`);
      values.push(typeof v === "boolean" ? (v ? 1 : 0) : v);
    }
    if (touch) {
      sets.push("updated_at = ?");
      values.push(Date.now());
    }
    if (!sets.length) return this.getThread(id) as Thread;
    values.push(id);
    this.db
      .prepare(`UPDATE threads SET ${sets.join(", ")} WHERE id = ?`)
      .run(...(values as (string | number | null)[]));
    return this.getThread(id) as Thread;
  }

  setWorktree(id: string, wt: Thread["worktree"]): Thread {
    this.db
      .prepare(
        "UPDATE threads SET worktree_path = ?, worktree_branch = ?, worktree_base = ?, updated_at = ? WHERE id = ?",
      )
      .run(wt?.path ?? null, wt?.branch ?? null, wt?.baseBranch ?? null, Date.now(), id);
    return this.getThread(id) as Thread;
  }

  deleteThread(id: string) {
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
  }

  // ----- thread groups (Wave 4) -----

  listThreadGroups(): ThreadGroup[] {
    const rows = this.db
      .prepare(
        "SELECT id, name, popped_out AS poppedOut FROM thread_groups ORDER BY created_at, id",
      )
      .all() as { id: string; name: string; poppedOut: number }[];
    return rows.map((r) => this.toThreadGroup(r));
  }

  getThreadGroup(id: string): ThreadGroup | undefined {
    const row = this.db
      .prepare("SELECT id, name, popped_out AS poppedOut FROM thread_groups WHERE id = ?")
      .get(id) as { id: string; name: string; poppedOut: number } | undefined;
    return row ? this.toThreadGroup(row) : undefined;
  }

  /**
   * Create a group. Unknown threadIds are omitted; returned `skipped` lists them.
   * Duplicate ids in the input are collapsed (first occurrence wins).
   */
  createThreadGroup(
    name: string,
    threadIds: string[] = [],
  ): { group: ThreadGroup; skippedThreadIds: string[] } {
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Group name is required");
    const { valid, skipped } = this.filterThreadIds(threadIds);
    const now = Date.now();
    const id = randomUUID();
    this.tx(() => {
      this.db
        .prepare(
          "INSERT INTO thread_groups (id, name, popped_out, created_at, updated_at) VALUES (?, ?, 0, ?, ?)",
        )
        .run(id, trimmed, now, now);
      this.replaceGroupMembers(id, valid);
    });
    return { group: this.getThreadGroup(id) as ThreadGroup, skippedThreadIds: skipped };
  }

  /**
   * Patch name and/or membership. Omitting `threadIds` leaves membership unchanged.
   * Unknown threadIds are omitted; returned `skipped` lists them.
   */
  updateThreadGroup(
    id: string,
    patch: { name?: string; threadIds?: string[]; poppedOut?: boolean },
  ): { group: ThreadGroup; skippedThreadIds: string[] } {
    const existing = this.getThreadGroup(id);
    if (!existing) throw new Error(`Thread group ${id} not found`);

    let skipped: string[] = [];
    let nextName = existing.name;
    if (patch.name !== undefined) {
      nextName = patch.name.trim();
      if (!nextName) throw new Error("Group name is required");
    }

    let nextMembers: string[] | undefined;
    if (patch.threadIds !== undefined) {
      const filtered = this.filterThreadIds(patch.threadIds);
      nextMembers = filtered.valid;
      skipped = filtered.skipped;
    }

    const nextPopped =
      patch.poppedOut !== undefined ? (patch.poppedOut ? 1 : 0) : existing.poppedOut ? 1 : 0;

    const now = Date.now();
    this.tx(() => {
      this.db
        .prepare("UPDATE thread_groups SET name = ?, popped_out = ?, updated_at = ? WHERE id = ?")
        .run(nextName, nextPopped, now, id);
      if (nextMembers !== undefined) this.replaceGroupMembers(id, nextMembers);
    });
    return { group: this.getThreadGroup(id) as ThreadGroup, skippedThreadIds: skipped };
  }

  deleteThreadGroup(id: string): boolean {
    const result = this.db.prepare("DELETE FROM thread_groups WHERE id = ?").run(id);
    return result.changes > 0;
  }

  // ----- push devices (Wave 3 — local registry only) -----

  listPushDevices(): PushDevice[] {
    return (
      this.db
        .prepare(
          `SELECT id, platform, token, created_at AS createdAt, updated_at AS updatedAt
           FROM push_devices ORDER BY created_at, id`,
        )
        .all() as {
        id: string;
        platform: string;
        token: string;
        createdAt: number;
        updatedAt: number;
      }[]
    ).map(toPushDevice);
  }

  getPushDevice(id: string): PushDevice | undefined {
    const row = this.db
      .prepare(
        `SELECT id, platform, token, created_at AS createdAt, updated_at AS updatedAt
         FROM push_devices WHERE id = ?`,
      )
      .get(id) as
      | {
          id: string;
          platform: string;
          token: string;
          createdAt: number;
          updatedAt: number;
        }
      | undefined;
    return row ? toPushDevice(row) : undefined;
  }

  findPushDeviceByToken(token: string): PushDevice | undefined {
    const row = this.db
      .prepare(
        `SELECT id, platform, token, created_at AS createdAt, updated_at AS updatedAt
         FROM push_devices WHERE token = ?`,
      )
      .get(token) as
      | {
          id: string;
          platform: string;
          token: string;
          createdAt: number;
          updatedAt: number;
        }
      | undefined;
    return row ? toPushDevice(row) : undefined;
  }

  /**
   * Upsert by token. Same token → update platform + updatedAt (created: false).
   * Never contacts Apple/Google.
   */
  registerPushDevice(
    platform: PushPlatform,
    token: string,
  ): { device: PushDevice; created: boolean } {
    const trimmed = token.trim();
    if (!trimmed) throw new Error("Push token is required");
    const now = Date.now();
    const existing = this.findPushDeviceByToken(trimmed);
    if (existing) {
      this.db
        .prepare("UPDATE push_devices SET platform = ?, updated_at = ? WHERE id = ?")
        .run(platform, now, existing.id);
      return { device: this.getPushDevice(existing.id) as PushDevice, created: false };
    }
    const id = randomUUID();
    this.db
      .prepare(
        "INSERT INTO push_devices (id, platform, token, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(id, platform, trimmed, now, now);
    return { device: this.getPushDevice(id) as PushDevice, created: true };
  }

  deletePushDevice(id: string): boolean {
    const result = this.db.prepare("DELETE FROM push_devices WHERE id = ?").run(id);
    return result.changes > 0;
  }

  private toThreadGroup(row: { id: string; name: string; poppedOut: number }): ThreadGroup {
    const members = this.db
      .prepare(
        "SELECT thread_id AS threadId FROM thread_group_members WHERE group_id = ? ORDER BY position, thread_id",
      )
      .all(row.id) as { threadId: string }[];
    return {
      id: row.id,
      name: row.name,
      threadIds: members.map((m) => m.threadId),
      poppedOut: row.poppedOut !== 0,
    };
  }

  /** Keep first occurrence of each id; drop ids that are not in `threads`. */
  private filterThreadIds(threadIds: string[]): { valid: string[]; skipped: string[] } {
    const seen = new Set<string>();
    const valid: string[] = [];
    const skipped: string[] = [];
    const exists = this.db.prepare("SELECT 1 AS ok FROM threads WHERE id = ? LIMIT 1");
    for (const id of threadIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      if ((exists.get(id) as { ok: number } | undefined)?.ok) valid.push(id);
      else skipped.push(id);
    }
    return { valid, skipped };
  }

  private replaceGroupMembers(groupId: string, threadIds: string[]) {
    this.db.prepare("DELETE FROM thread_group_members WHERE group_id = ?").run(groupId);
    const insert = this.db.prepare(
      "INSERT INTO thread_group_members (group_id, thread_id, position) VALUES (?, ?, ?)",
    );
    threadIds.forEach((threadId, position) => {
      insert.run(groupId, threadId, position);
    });
  }

  // ----- events -----

  /** Atomically assigns the next seq for the thread and stores the event. */
  appendEvent(threadId: string, body: EventBody, at?: number): ThreadEvent {
    const createdAt = at ?? Date.now();
    return this.tx(() => {
      const { last_seq } = this.db
        .prepare(
          "UPDATE threads SET last_seq = last_seq + 1, updated_at = ? WHERE id = ? RETURNING last_seq",
        )
        .get(createdAt, threadId) as { last_seq: number };
      this.db
        .prepare(
          "INSERT INTO events (thread_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(threadId, last_seq, body.type, JSON.stringify(body), createdAt);
      if (body.type === "turn.completed") this.applyUsage(threadId, body);
      return { ...body, seq: last_seq, threadId, createdAt } as ThreadEvent;
    });
  }

  /**
   * Agents like Claude report session-cumulative cost/tokens. We store the last
   * values per session and only add the delta to the lifetime totals.
   */
  private applyUsage(threadId: string, body: Extract<EventBody, { type: "turn.completed" }>) {
    const cost = body.costUsd ?? 0;
    const tok = body.tokens ?? 0;
    const own = turnDelta(body);
    if (!(cost > 0 || tok > 0 || own)) return;
    const row = this.db
      .prepare(
        "SELECT session_id, usage_session_id, usage_session_cost, usage_session_tokens FROM threads WHERE id = ?",
      )
      .get(threadId) as
      | {
          session_id: string | null;
          usage_session_id: string | null;
          usage_session_cost: number | null;
          usage_session_tokens: number | null;
        }
      | undefined;
    if (!row) return;
    const sameSession = row.session_id != null && row.session_id === row.usage_session_id;
    // A lower total means Claude Code restarted (it counts per process): this is all new usage.
    const prevCost = row.usage_session_cost ?? 0;
    const prevTok = row.usage_session_tokens ?? 0;
    // Turns that report their own figures need no guessing (a resumed or forked session's first
    // running total includes turns from before, which the guess below would count again).
    const dCost = own ? own.cost : sameSession && cost >= prevCost ? cost - prevCost : cost;
    const dTok = own ? own.tokens : sameSession && tok >= prevTok ? tok - prevTok : tok;
    this.db
      .prepare(
        `UPDATE threads SET
          cost_usd = COALESCE(cost_usd, 0) + ?,
          tokens = COALESCE(tokens, 0) + ?,
          usage_session_id = ?,
          usage_session_cost = ?,
          usage_session_tokens = ?
        WHERE id = ?`,
      )
      .run(dCost, dTok, row.session_id, cost, tok, threadId);
  }

  /**
   * Copies a thread from another Rig (the cloud computer and back): creates or updates its row in
   * `projectId` and adds the events it doesn't have yet, keeping their seq numbers. A worktree
   * here stays as it is; the other side's worktree path means nothing on this machine.
   */
  importThread(t: Thread, projectId: string, events: ThreadEvent[]) {
    this.tx(() => {
      const have = this.db.prepare("SELECT last_seq FROM threads WHERE id = ?").get(t.id) as
        | { last_seq: number }
        | undefined;
      const lastSeq = Math.max(have?.last_seq ?? 0, t.lastSeq, ...events.map((e) => e.seq));
      const status = "idle";
      if (have)
        this.db
          .prepare(
            `UPDATE threads SET title = ?, provider = ?, model = ?, session_id = ?, mode = ?,
              status = ?, last_seq = ?, archived_at = ?, cost_usd = ?, tokens = ?,
              updated_at = MAX(updated_at, ?) WHERE id = ?`,
          )
          .run(
            t.title,
            t.provider,
            t.model,
            t.sessionId,
            t.mode,
            status,
            lastSeq,
            t.archivedAt,
            t.costUsd,
            t.tokens,
            t.updatedAt,
            t.id,
          );
      else
        this.db
          .prepare(
            `INSERT INTO threads (id, project_id, title, provider, model, session_id, mode, status,
              last_seq, archived_at, cost_usd, tokens, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            t.id,
            projectId,
            t.title,
            t.provider,
            t.model,
            t.sessionId,
            t.mode,
            status,
            lastSeq,
            t.archivedAt,
            t.costUsd,
            t.tokens,
            t.createdAt,
            t.updatedAt,
          );
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO events (thread_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const e of events) {
        const { seq, threadId: _t, createdAt, ...body } = e;
        insert.run(t.id, seq, body.type, JSON.stringify(body), createdAt);
      }
    });
  }

  eventsAfter(threadId: string, afterSeq: number): ThreadEvent[] {
    const rows = this.db
      .prepare(
        "SELECT seq, payload, created_at FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq",
      )
      .all(threadId, afterSeq) as { seq: number; payload: string; created_at: number }[];
    return rows.map((r) => ({
      ...JSON.parse(r.payload),
      seq: r.seq,
      threadId,
      createdAt: r.created_at,
    }));
  }

  /**
   * Threads whose messages contain `query` (case-insensitive for ASCII), newest match first,
   * with a short snippet around the first match in each thread.
   */
  searchMessages(query: string, limit = 50): { threadId: string; seq: number; snippet: string }[] {
    const q = query.trim();
    if (!q) return [];
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT thread_id AS threadId, seq, json_extract(payload, '$.text') AS text FROM events
         WHERE type IN ('user.message', 'assistant.text')
         AND json_extract(payload, '$.text') LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC, seq DESC LIMIT 2000`,
      )
      .all(like) as { threadId: string; seq: number; text: string }[];
    const out: { threadId: string; seq: number; snippet: string }[] = [];
    const seen = new Set<string>();
    const needle = q.toLowerCase();
    for (const r of rows) {
      if (seen.has(r.threadId)) continue;
      seen.add(r.threadId);
      out.push({ threadId: r.threadId, seq: r.seq, snippet: snippet(r.text, needle) });
      if (out.length >= limit) break;
    }
    return out;
  }

  /** approval.requested events that never got an approval.resolved. */
  unresolvedApprovals(threadId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT json_extract(payload, '$.approvalId') AS id FROM events
         WHERE thread_id = ? AND type = 'approval.requested'
         AND json_extract(payload, '$.approvalId') NOT IN (
           SELECT json_extract(payload, '$.approvalId') FROM events
           WHERE thread_id = ? AND type = 'approval.resolved')`,
      )
      .all(threadId, threadId) as { id: string }[];
    return rows.map((r) => r.id);
  }

  /**
   * Cost/token totals for the Usage page. Walks turn.completed events and converts
   * session-cumulative reports into per-turn deltas (same rules as applyUsage).
   */
  usageSummary(range: UsageRange): UsageSummary {
    const until = Date.now();
    const ms =
      range === "24h"
        ? 24 * 60 * 60_000
        : range === "7d"
          ? 7 * 24 * 60 * 60_000
          : range === "90d"
            ? 90 * 24 * 60 * 60_000
            : 30 * 24 * 60 * 60_000;
    const since = until - ms;

    // Pull a little before `since` so the first in-window delta isn't inflated
    // when Claude's counters are session-cumulative.
    const lookback = since - 7 * 24 * 60 * 60_000;
    const rows = this.db
      .prepare(
        `SELECT e.thread_id AS threadId, e.seq, e.payload, e.created_at AS createdAt,
                t.provider, t.model, t.session_id AS sessionId
         FROM events e
         JOIN threads t ON t.id = e.thread_id
         WHERE e.type = 'turn.completed' AND e.created_at >= ?
         ORDER BY e.thread_id, e.seq`,
      )
      .all(lookback) as {
      threadId: string;
      seq: number;
      payload: string;
      createdAt: number;
      provider: ProviderId;
      model: string | null;
      sessionId: string | null;
    }[];

    type DayAcc = { costUsd: number; tokens: number };
    type ModelAcc = DayAcc;
    type ProvAcc = DayAcc & { models: Map<string, ModelAcc> };
    const days = new Map<string, DayAcc>();
    const providers = new Map<ProviderId, ProvAcc>();
    let totalCost = 0;
    let totalTok = 0;
    let turns = 0;

    let prevThread: string | null = null;
    let prevSession: string | null = null;
    let sessionCost = 0;
    let sessionTok = 0;

    for (const row of rows) {
      if (row.threadId !== prevThread) {
        prevThread = row.threadId;
        prevSession = null;
        sessionCost = 0;
        sessionTok = 0;
      }
      const body = JSON.parse(row.payload) as Extract<EventBody, { type: "turn.completed" }>;
      const cost = body.costUsd ?? 0;
      const tok = body.tokens ?? 0;
      const own = turnDelta(body);
      if (!(cost > 0 || tok > 0 || own)) continue;

      const sessionKey = row.sessionId ?? row.threadId;
      const sameSession = prevSession != null && prevSession === sessionKey;
      // Drop in cumulative counters ⇒ new session (or agent restarted).
      const reset = sameSession && cost + tok > 0 && cost < sessionCost - 1e-9;
      let dCost: number;
      let dTok: number;
      if (own) {
        dCost = own.cost;
        dTok = own.tokens;
        sessionCost = cost;
        sessionTok = tok;
        prevSession = sessionKey;
      } else if (!sameSession || reset) {
        dCost = cost;
        dTok = tok;
        sessionCost = cost;
        sessionTok = tok;
        prevSession = sessionKey;
      } else {
        dCost = Math.max(0, cost - sessionCost);
        dTok = Math.max(0, tok - sessionTok);
        sessionCost = Math.max(sessionCost, cost);
        sessionTok = Math.max(sessionTok, tok);
      }
      if (!(dCost > 0 || dTok > 0)) continue;
      if (row.createdAt < since) continue;

      turns++;
      totalCost += dCost;
      totalTok += dTok;

      const day = localDay(row.createdAt);
      const d = days.get(day) ?? { costUsd: 0, tokens: 0 };
      d.costUsd += dCost;
      d.tokens += dTok;
      days.set(day, d);

      const p = providers.get(row.provider) ?? {
        costUsd: 0,
        tokens: 0,
        models: new Map<string, ModelAcc>(),
      };
      p.costUsd += dCost;
      p.tokens += dTok;
      const modelKey = row.model ?? "";
      const m = p.models.get(modelKey) ?? { costUsd: 0, tokens: 0 };
      m.costUsd += dCost;
      m.tokens += dTok;
      p.models.set(modelKey, m);
      providers.set(row.provider, p);
    }

    const dayRows: UsageDay[] = [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, v]) => ({ day, costUsd: roundMoney(v.costUsd), tokens: Math.round(v.tokens) }));

    const providerRows: UsageProviderRow[] = [...providers.entries()]
      .map(([provider, v]) => ({
        provider,
        costUsd: roundMoney(v.costUsd),
        tokens: Math.round(v.tokens),
        models: [...v.models.entries()]
          .map(([model, mv]) => ({
            model: model || null,
            costUsd: roundMoney(mv.costUsd),
            tokens: Math.round(mv.tokens),
          }))
          .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens),
      }))
      .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens);

    return {
      range,
      since,
      until,
      costUsd: roundMoney(totalCost),
      tokens: Math.round(totalTok),
      turns,
      days: dayRows,
      providers: providerRows,
    };
  }
}

/** Local calendar day for bucketing charts. */
function localDay(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function roundMoney(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}

/** About 90 characters of `text` around the first occurrence of `needle`, on one line. */
export function snippet(text: string, needle: string, width = 90): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const at = Math.max(0, flat.toLowerCase().indexOf(needle));
  const start = Math.max(0, Math.min(at - 30, flat.length - width));
  const end = Math.min(flat.length, start + width);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}
