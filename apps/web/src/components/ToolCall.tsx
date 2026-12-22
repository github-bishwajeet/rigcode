import {
  ChevronRight,
  FilePen,
  FileText,
  Globe,
  ListTodo,
  Search,
  Terminal,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { Highlighted, languageFor } from "../lib/highlight";
import { extractMediaFromSteps, extractMediaFromText } from "../lib/media";
import { Diff, UnifiedDiff } from "./Diff";
import { Markdown } from "./Markdown";
import { MediaGrid } from "./MediaGallery";

type Input = Record<string, unknown>;
type Result = { isError: boolean; content: string } | undefined;

const str = (v: unknown) => (typeof v === "string" ? v : "");

function summary(name: string, input: Input, cwd: string): string {
  const rel = (p: string) => (p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p);
  if (name === "Patch" && Array.isArray(input.changes)) {
    const files = (input.changes as Input[]).map((c) => rel(str(c.path)));
    return files.length === 1 ? (files[0] ?? "") : `${files.length} files`;
  }
  if (input.file_path) return rel(str(input.file_path));
  if (input.command) return str(input.command).split("\n")[0] ?? "";
  if (input.pattern) return str(input.pattern);
  if (input.url) return str(input.url);
  if (input.description) return str(input.description);
  return name;
}

function icon(name: string) {
  if (["Edit", "MultiEdit", "Write", "NotebookEdit", "Patch"].includes(name))
    return <FilePen size={14} />;
  if (name === "Read") return <FileText size={14} />;
  if (name === "Bash") return <Terminal size={14} />;
  if (["Grep", "Glob", "WebSearch"].includes(name)) return <Search size={14} />;
  if (name === "WebFetch") return <Globe size={14} />;
  if (name === "TodoWrite") return <ListTodo size={14} />;
  return <Wrench size={14} />;
}

/** Shows what a tool will do: a diff for edits, the command for Bash, raw input otherwise. */
export function ToolPreview({ name, input }: { name: string; input: Input }) {
  if (name === "Edit") return <Diff before={str(input.old_string)} after={str(input.new_string)} />;
  if (name === "MultiEdit" && Array.isArray(input.edits))
    return (
      <div className="space-y-2">
        {(input.edits as Input[]).map((e, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: edits have no ids
          <Diff key={i} before={str(e.old_string)} after={str(e.new_string)} />
        ))}
      </div>
    );
  if (name === "Write")
    return (
      <pre className="max-h-[32rem] overflow-auto rounded-md border border-border border-l-2 border-l-emerald-600/70 bg-background p-2 font-mono text-xs leading-5 text-foreground/90">
        <Highlighted code={str(input.content)} language={languageFor(str(input.file_path))} />
      </pre>
    );
  if (name === "Patch" && Array.isArray(input.changes))
    return (
      <div className="space-y-2">
        {(input.changes as Input[]).map((c, i) => {
          const kind = str((c.kind as Input | undefined)?.type) || "update";
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: changes have no ids
            <div key={i}>
              <div className="mb-1 font-mono text-xs text-muted-foreground">
                {kind === "add" ? "New file " : kind === "delete" ? "Delete " : ""}
                {str(c.path)}
              </div>
              {kind === "delete" ? null : kind === "add" && !/^(@@|---|\+)/m.test(str(c.diff)) ? (
                <Diff before="" after={str(c.diff)} />
              ) : (
                <UnifiedDiff text={str(c.diff)} />
              )}
            </div>
          );
        })}
      </div>
    );
  if (name === "WebFetch")
    return (
      <div className="space-y-1 rounded-md border border-border bg-background p-2 text-xs">
        <div className="font-mono break-all text-foreground/90">{str(input.url)}</div>
        {str(input.prompt) && <div className="text-muted-foreground">{str(input.prompt)}</div>}
      </div>
    );
  if (name === "Bash")
    return (
      <pre className="overflow-x-auto rounded-md border border-border bg-background p-2 font-mono text-xs text-foreground/90">
        $ {str(input.command)}
      </pre>
    );
  return (
    <pre className="overflow-x-auto rounded-md border border-border bg-background p-2 font-mono text-xs text-muted-foreground">
      {JSON.stringify(input, null, 2)}
    </pre>
  );
}

const EDITS = ["Edit", "MultiEdit", "Write", "NotebookEdit", "Patch"];

/** What a step did, in words: "Ran", "Read", "Edited"… */
function verb(name: string, done: boolean): string {
  const v: Record<string, [string, string]> = {
    Bash: ["Running", "Ran"],
    Read: ["Reading", "Read"],
    Edit: ["Editing", "Edited"],
    MultiEdit: ["Editing", "Edited"],
    Patch: ["Editing", "Edited"],
    NotebookEdit: ["Editing", "Edited"],
    Write: ["Writing", "Wrote"],
    Grep: ["Searching", "Searched"],
    Glob: ["Finding files", "Found files"],
    WebFetch: ["Fetching", "Fetched"],
    WebSearch: ["Searching the web", "Searched the web"],
    TodoWrite: ["Updating the plan", "Updated the plan"],
    Task: ["Running an agent", "Ran an agent"],
  };
  return v[name]?.[done ? 1 : 0] ?? name;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Ran 3 commands, read 2 files, edited 1 file". */
function groupSummary(calls: ToolStep[]): string {
  const count = (pred: (n: string) => boolean) => calls.filter((c) => pred(c.name)).length;
  const parts: string[] = [];
  const commands = count((n) => n === "Bash");
  const reads = count((n) => n === "Read");
  const edits = count((n) => EDITS.includes(n));
  const searches = count((n) => ["Grep", "Glob", "WebSearch"].includes(n));
  const fetches = count((n) => n === "WebFetch");
  const other = calls.length - commands - reads - edits - searches - fetches;
  if (commands) parts.push(`ran ${plural(commands, "command", "commands")}`);
  if (reads) parts.push(`read ${plural(reads, "file", "files")}`);
  if (edits) parts.push(`edited ${plural(edits, "file", "files")}`);
  if (searches) parts.push(`searched ${plural(searches, "time", "times")}`);
  if (fetches) parts.push(`fetched ${plural(fetches, "page", "pages")}`);
  if (other) parts.push(`used ${plural(other, "other tool", "other tools")}`);
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export type ToolStep = { id: string; name: string; input: Input; result: Result };

/** One step as a single quiet line, expandable to its input and output. */
function ToolRow({
  step,
  cwd,
  showMedia = true,
  live,
}: {
  step: ToolStep;
  cwd: string;
  /** The turn is still going: a step with no result yet is in progress, not cut off. */
  live: boolean;
  /** When false, parent ToolGroup owns the MediaGrid (avoids duplicates). */
  showMedia?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const { name, input, result } = step;
  const running = !result && live;
  const cutOff = !result && !live;
  const isEdit = EDITS.includes(name);
  const media = useMemo(
    () => (showMedia ? extractMediaFromSteps([{ input, result }], cwd) : []),
    [input, result, cwd, showMedia],
  );
  return (
    <div>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group/row flex w-full min-w-0 items-center gap-2 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground outline-none hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          <span className="shrink-0">
            {running ? <Spinner className="size-3.5" /> : icon(name)}
          </span>
          <span className={cn("shrink-0", running && "rig-shimmer")}>{verb(name, !running)}</span>
          <span className="truncate font-mono text-2xs text-muted-foreground/80">
            {summary(name, input, cwd)}
          </span>
          {result?.isError && <span className="shrink-0 text-2xs text-red-400">failed</span>}
          {cutOff && <span className="shrink-0 text-2xs text-muted-foreground/70">no result</span>}
          <ChevronRight
            size={12}
            className={cn(
              "ml-auto shrink-0 opacity-0 transition group-hover/row:opacity-100",
              open && "rotate-90 opacity-100",
            )}
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-1 mb-2 ml-6 space-y-2">
            <ToolPreview name={name} input={input} />
            {result &&
              !(isEdit && !result.isError) &&
              (() => {
                const nested = extractMediaFromText(result.content || "", cwd);
                if (nested.length || /!\[.*\]\(\/__rig\/attachments\//.test(result.content)) {
                  return (
                    <div
                      className={cn(
                        "max-h-80 overflow-auto rounded-md border bg-background p-2 text-xs",
                        result.isError ? "text-destructive" : "text-muted-foreground",
                      )}
                    >
                      <Markdown text={result.content || "(no output)"} cwd={cwd} />
                    </div>
                  );
                }
                return (
                  <pre
                    className={cn(
                      "max-h-80 overflow-auto rounded-md border bg-background p-2 font-mono text-xs whitespace-pre-wrap",
                      result.isError ? "text-destructive" : "text-muted-foreground",
                    )}
                  >
                    {result.content || "(no output)"}
                  </pre>
                );
              })()}
          </div>
        </CollapsibleContent>
      </Collapsible>
      {/* Always show media outside the fold so Cursor Read/generateImage previews aren't hidden. */}
      <MediaGrid items={media} />
    </div>
  );
}

/**
 * A run of tool calls in a row, folded into one line ("Ran 3 commands, read 2 files"). While the
 * agent is still on it, the step in progress shows below; open it to see every step.
 */
export function ToolGroup({ steps, cwd, live }: { steps: ToolStep[]; cwd: string; live: boolean }) {
  const [open, setOpen] = useState(false);
  const media = useMemo(() => extractMediaFromSteps(steps, cwd), [steps, cwd]);
  const current = live ? steps.findLast((s) => !s.result) : undefined;
  const failed = steps.filter((s) => s.result?.isError).length;
  // Past tense only for steps that finished: an edit waiting for approval hasn't edited anything.
  const finished = live ? steps.filter((s) => s.result) : steps;
  return (
    <div>
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger className="group/grp flex w-full items-center gap-1.5 rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50">
          <span>{finished.length ? groupSummary(finished) : "Working"}</span>
          {failed > 0 && <span className="text-2xs text-muted-foreground">{failed} failed</span>}
          <ChevronRight
            size={12}
            className={cn("shrink-0 transition-transform", open && "rotate-90")}
          />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <div className="mt-0.5 ml-1.5 border-l pl-1.5">
            {steps.map((s) => (
              <ToolRow key={s.id} step={s} cwd={cwd} showMedia={false} live={live} />
            ))}
          </div>
        </CollapsibleContent>
        {!open && current && (
          <div className="ml-1.5 border-l pl-1.5">
            <ToolRow step={current} cwd={cwd} showMedia={false} live={live} />
          </div>
        )}
      </Collapsible>
      <MediaGrid items={media} />
    </div>
  );
}
