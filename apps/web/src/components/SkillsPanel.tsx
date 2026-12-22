import type { SkillCategory, SkillInfo, SkillsResult } from "@rigcode/contracts";
import { ExternalLink, FileCode2, RefreshCw, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { cn } from "@/lib/utils";
import { request } from "../lib/connection";
import { showToast, useRig } from "../store";

const CATEGORIES: { id: SkillCategory; title: string }[] = [
  { id: "debugging", title: "Debugging and checking work" },
  { id: "web", title: "Web and UI" },
  { id: "github", title: "GitHub" },
  { id: "security", title: "Security" },
  { id: "documents", title: "Documents" },
  { id: "building", title: "Building tools" },
];

const ALL = "all";

/**
 * Rig's reviewed skills: ready-made instructions agents pick up when a task calls for them.
 * On for all projects, or just for one (saved in its repo).
 */
export function SkillsPanel() {
  const projects = useRig((s) => s.projects);
  const list = useMemo(
    () => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  const [scope, setScope] = useState<string>(ALL);
  const projectId = scope === ALL ? undefined : scope;
  const [data, setData] = useState<SkillsResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [updating, setUpdating] = useState(false);

  // A project that was removed while picked: back to all projects.
  useEffect(() => {
    if (projectId && !projects[projectId]) setScope(ALL);
  }, [projectId, projects]);

  const load = useCallback(async () => {
    setError(null);
    try {
      setData(await request<SkillsResult>({ type: "skills.list", projectId }));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [projectId]);

  useEffect(() => {
    setData(null);
    void load();
  }, [load]);

  const report = (r: SkillsResult) => {
    setData(r);
    for (const p of r.problems) showToast(p, "info");
  };

  const toggle = async (skill: SkillInfo, on: boolean) => {
    setBusy((b) => new Set(b).add(skill.id));
    try {
      report(await request<SkillsResult>({ type: "skills.set", skillId: skill.id, on, projectId }));
      showToast(
        on
          ? `${skill.title} is on${projectId ? " for this project" : " for all projects"}. Agents use it from the next message.`
          : `${skill.title} is off.`,
        "info",
      );
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy((b) => {
        const next = new Set(b);
        next.delete(skill.id);
        return next;
      });
    }
  };

  const update = async () => {
    if (!projectId) return;
    setUpdating(true);
    try {
      report(await request<SkillsResult>({ type: "skills.update", projectId }));
    } catch (e) {
      showToast(e instanceof Error ? e.message : String(e));
    } finally {
      setUpdating(false);
    }
  };

  const outdated = data?.skills.some((s) => s.projectOutdated);
  const onCount = data?.skills.filter((s) => s.global || s.project).length ?? 0;

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 py-6 sm:px-6 sm:py-10">
        <div className="mb-5">
          <h1 className="text-lg font-semibold tracking-tight">Skills</h1>
          <p className="mt-1.5 max-w-lg text-[13px] leading-relaxed text-muted-foreground">
            Ready-made know-how that makes agents better at specific jobs, so you don't have to
            write your own instructions. An agent reads a skill only when a task calls for it, so
            turning on several costs almost nothing.
          </p>
          <p className="mt-2 flex max-w-lg items-start gap-1.5 text-xs leading-relaxed text-muted-foreground">
            <ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-emerald-500" />
            Rig read each one before listing it, and installs exactly that version: every file is
            checked against its fingerprint.
          </p>
        </div>

        <div className="mb-6 flex flex-wrap items-center gap-2 text-[13px]">
          <span className="text-muted-foreground">Turn on for</span>
          <Select value={scope} onValueChange={setScope}>
            <SelectTrigger size="sm" className="w-56" aria-label="Which projects">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All projects</SelectItem>
              {list.map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.name} only
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {data && onCount > 0 && (
            <span className="text-xs text-muted-foreground">{onCount} on</span>
          )}
        </div>

        {projectId && (
          <p className="-mt-3 mb-6 max-w-lg text-xs leading-relaxed text-muted-foreground">
            Saved in the project's <code className="font-mono text-[11px]">.claude/skills</code> and{" "}
            <code className="font-mono text-[11px]">.agents/skills</code> folders, so teammates get
            them too once you commit them.
          </p>
        )}

        {outdated && (
          <div className="mb-6 flex items-center gap-3 rounded-xl border bg-card/60 px-3.5 py-3 text-[13px]">
            <span className="min-w-0 flex-1 text-muted-foreground">
              Some of this project's skills have a newer reviewed version.
            </span>
            <Button size="sm" variant="outline" onClick={() => void update()} disabled={updating}>
              {updating ? <Spinner className="size-3.5" /> : <RefreshCw className="size-3.5" />}
              Update
            </Button>
          </div>
        )}

        {error ? (
          <div className="flex items-center gap-3 text-[13px] text-muted-foreground">
            {error}
            <Button size="sm" variant="ghost" onClick={() => void load()}>
              Try again
            </Button>
          </div>
        ) : !data ? (
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <Spinner /> Loading skills…
          </div>
        ) : (
          <div className="space-y-8">
            {CATEGORIES.map((c) => {
              const items = data.skills.filter((s) => s.category === c.id);
              if (!items.length) return null;
              return (
                <section key={c.id}>
                  <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                    {c.title}
                  </h2>
                  <ul className="divide-y rounded-xl border bg-card/60">
                    {items.map((s) => (
                      <SkillRow
                        key={s.id}
                        skill={s}
                        scoped={!!projectId}
                        busy={busy.has(s.id)}
                        onToggle={(on) => void toggle(s, on)}
                      />
                    ))}
                  </ul>
                </section>
              );
            })}
            <p className="text-xs leading-relaxed text-muted-foreground">
              Claude Code, Codex, Gemini, Cursor, OpenCode, Kiro and Pi find skills by themselves.
              Other agents get a short list of the skills that are on when a conversation starts,
              and read one when they need it.
            </p>
          </div>
        )}
      </div>
    </div>
  );
}

function SkillRow({
  skill,
  scoped,
  busy,
  onToggle,
}: {
  skill: SkillInfo;
  scoped: boolean;
  busy: boolean;
  onToggle: (on: boolean) => void;
}) {
  // Looking at one project: a skill on for all projects is already on here.
  const viaGlobal = scoped && skill.global;
  const on = scoped ? viaGlobal || !!skill.project : skill.global;
  const id = `skill-${skill.id}`;
  return (
    <li className="flex items-start gap-3 px-3.5 py-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <label htmlFor={id} className="cursor-pointer text-[13px] font-medium">
            {skill.title}
          </label>
          <span className="text-2xs text-muted-foreground">{skill.publisher}</span>
        </div>
        <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">{skill.summary}</p>
        {skill.note && (
          <p className="mt-1 text-xs leading-relaxed text-amber-700 dark:text-amber-300/90">
            {skill.note}
          </p>
        )}
        <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs text-muted-foreground">
          {skill.scripts && (
            <span
              className="flex items-center gap-1"
              title="The agent may run the scripts that come with this skill"
            >
              <FileCode2 className="size-3" /> Includes scripts
            </span>
          )}
          {skill.needs.length > 0 && <span>Needs {skill.needs.join(", ")}</span>}
          <span>{skill.license}</span>
          <a
            href={skill.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-1 hover:text-foreground"
          >
            Reviewed version <ExternalLink className="size-3" />
          </a>
          {viaGlobal && <span>On for all projects</span>}
        </div>
      </div>
      <div className="flex h-6 shrink-0 items-center gap-2">
        {busy && <Spinner className="size-3.5 text-muted-foreground" />}
        <Switch
          id={id}
          checked={on}
          disabled={busy || viaGlobal}
          onCheckedChange={onToggle}
          aria-label={`${skill.title}${scoped ? " for this project" : " for all projects"}`}
          className={cn(viaGlobal && "opacity-60")}
        />
      </div>
    </li>
  );
}
