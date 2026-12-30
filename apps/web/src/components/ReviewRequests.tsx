/**
 * Tells you when someone asks one of your GitHub accounts to review a pull request: a toast with
 * "AI review" (an agent reviews it in a new thread) and "Review on GitHub", plus a system
 * notification when Rig isn't in front.
 */
import type { Project, ReviewRequest, ReviewRequestsResult, Thread } from "@rigcode/contracts";
import { ExternalLink, GitPullRequest, Sparkles, X } from "lucide-react";
import { useEffect } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { request, run } from "../lib/connection";
import { isPopOutWindow } from "../lib/pop-out";
import { createThread } from "../lib/providers";
import { notify } from "../lib/settings";
import { get, selectThread, showToast, useRig } from "../store";

const POLL_MS = 3 * 60_000;
const SEEN_KEY = "rig.reviewRequestsSeen";
const DAY = 24 * 3600_000;

function readSeen(): string[] | null {
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    return raw ? (JSON.parse(raw) as string[]) : null;
  } catch {
    return null;
  }
}

function writeSeen(ids: string[]) {
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(ids.slice(-300)));
  } catch {}
}

/** The thread's first message: review, report, change nothing on GitHub. */
function reviewPrompt(r: ReviewRequest, checkout: boolean, accounts: string[]) {
  const ref = `${r.number} -R ${r.repo}`;
  const lines = [
    `Review pull request #${r.number} in ${r.repo}: "${r.title}" (${r.url}).`,
    "",
    `Read it with \`gh pr view ${ref} --comments\` and \`gh pr diff ${ref}\`.`,
  ];
  if (checkout)
    lines.push(
      `This folder is a separate worktree of the repo, so read the code around the changes too. To run or test the PR here, use \`gh pr checkout ${r.number}\`.`,
    );
  if (accounts.length > 1)
    lines.push(
      `The request went to the GitHub account ${r.account}. If gh can't see the repo, run it as that account: \`GH_TOKEN=$(gh auth token --user ${r.account}) gh ...\`.`,
    );
  lines.push(
    "",
    "Look for bugs, security problems, missing tests and changes that break existing behaviour. List findings most important first, each with the file and line, and say plainly if it looks good.",
    "Don't post comments, approve, request changes or push anything unless I ask.",
  );
  return lines.join("\n");
}

/** A new thread where an agent reviews the pull request (and changes nothing on GitHub). */
export async function aiReview(r: ReviewRequest, result: ReviewRequestsResult) {
  try {
    let projectId = r.projectId && get().projects[r.projectId] ? r.projectId : null;
    const checkout = Boolean(projectId);
    if (!projectId) {
      // Not a Rig project: review from a scratch folder, reading the PR through gh.
      const p = await request<Project>({
        type: "project.add",
        path: result.reviewsDir,
        create: true,
      });
      projectId = p.id;
    }
    const thread = await createThread(projectId, get().providers);
    if (!thread) return;
    if (checkout)
      await request<Thread>({
        type: "thread.setWorktree",
        threadId: thread.id,
        enabled: true,
      }).catch(() => undefined);
    await run({
      type: "thread.rename",
      threadId: thread.id,
      title: `Review #${r.number}: ${r.title}`.slice(0, 200),
    });
    selectThread(thread.id);
    await run({
      type: "turn.send",
      threadId: thread.id,
      text: reviewPrompt(r, checkout, result.accounts),
    });
  } catch (e) {
    showToast((e as Error).message);
  }
}

function ReviewCard({
  r,
  result,
  description,
  onClose,
}: {
  r: ReviewRequest;
  result: ReviewRequestsResult;
  description: string;
  onClose: () => void;
}) {
  return (
    <div className="w-[356px] max-w-[calc(100vw-2rem)] rounded-xl border bg-popover p-3.5 text-popover-foreground shadow-lg">
      <div className="flex items-start gap-2.5">
        <GitPullRequest className="mt-0.5 size-4 shrink-0 text-emerald-400" />
        <div className="min-w-0 flex-1">
          <p className="text-2xs font-medium uppercase tracking-wide text-muted-foreground">
            Review requested
          </p>
          <p className="mt-0.5 line-clamp-2 text-sm font-medium leading-snug" title={r.title}>
            {r.title}
          </p>
          <p className="mt-1 truncate text-xs text-muted-foreground" title={description}>
            {description}
          </p>
        </div>
        <button
          type="button"
          aria-label="Dismiss"
          onClick={onClose}
          className="-mt-1 -mr-1 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <X className="size-3.5" />
        </button>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            window.open(`${r.url}/files`, "_blank", "noopener");
            onClose();
          }}
        >
          <ExternalLink /> Review on GitHub
        </Button>
        <Button
          size="sm"
          onClick={() => {
            onClose();
            void aiReview(r, result);
          }}
        >
          <Sparkles /> AI review
        </Button>
      </div>
    </div>
  );
}

function announce(r: ReviewRequest, result: ReviewRequestsResult) {
  const who = r.author ? `${r.author} asked` : "You were asked";
  const as = result.accounts.length > 1 ? ` as ${r.account}` : "";
  const description = `${who}${as} · ${r.repo}#${r.number}${r.draft ? " · draft" : ""}`;
  toast.custom(
    (id) => (
      <ReviewCard
        r={r}
        result={result}
        description={description}
        onClose={() => toast.dismiss(id)}
      />
    ),
    { id: r.id, duration: Number.POSITIVE_INFINITY },
  );
  void notify(`Review requested: ${r.title}`, description);
}

let timer: ReturnType<typeof setInterval> | null = null;
let busy = false;

async function check() {
  if (busy || get().status !== "connected") return;
  busy = true;
  try {
    const result = await request<ReviewRequestsResult>({ type: "github.reviewRequests" });
    const seen = readSeen();
    // First check on this computer: only bring up requests from the last day, not the backlog.
    const fresh = result.requests.filter((r) =>
      seen ? !seen.includes(r.id) : Date.now() - r.updatedAt < DAY,
    );
    for (const r of fresh.slice(0, 3)) announce(r, result);
    if (!seen || fresh.length)
      writeSeen([...new Set([...(seen ?? []), ...result.requests.map((r) => r.id)])]);
  } catch {
    // gh missing or offline: try again next time.
  } finally {
    busy = false;
  }
}

/** Mounted once in the app; checks a few seconds after connecting, then every few minutes. */
export function ReviewRequestsWatcher() {
  const connected = useRig((s) => s.status === "connected");
  useEffect(() => {
    if (!connected || isPopOutWindow()) return;
    const first = setTimeout(() => void check(), 5000);
    timer ??= setInterval(() => void check(), POLL_MS);
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
      timer = null;
    };
  }, [connected]);
  return null;
}
