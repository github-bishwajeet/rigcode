import type { SecretInfo, SecretScope, SecretsList } from "@rigcode/contracts";
import { Copy, Eye, EyeOff, KeyRound, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { request } from "../lib/connection";
import {
  onSecretsChanged,
  SECRET_FOCUS_EVENT,
  SECRET_SERVICES,
  takeSecretFocus,
} from "../lib/secrets";
import { useRig } from "../store";
import { confirmAction } from "./confirm";
import { IconButton } from "./IconButton";

const SOURCE: Record<SecretInfo["source"], string> = {
  chat: "From chat",
  settings: "Added here",
  agent: "Saved by an agent",
};

function when(ms: number | null): string {
  if (!ms) return "never";
  const d = Date.now() - ms;
  if (d < 60_000) return "just now";
  if (d < 3_600_000) return `${Math.round(d / 60_000)} min ago`;
  if (d < 86_400_000) return `${Math.round(d / 3_600_000)} h ago`;
  if (d < 7 * 86_400_000) return `${Math.round(d / 86_400_000)} d ago`;
  return new Date(ms).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-6">
      <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h2>
      <div data-rig="card" className="divide-y rounded-xl border bg-card/60">
        {children}
      </div>
    </section>
  );
}

/**
 * Settings → Secrets: the keys Rig keeps on the computer for agents. Values show only on that
 * computer's own window (the server decides: `canReveal`); a phone or the web can add, rename,
 * change where a secret applies and delete, but never see a value.
 */
export function SecretsSettings() {
  const projects = useRig((s) => s.projects);
  const [list, setList] = useState<SecretsList | null>(null);
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<SecretInfo | "new" | null>(null);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [focus, setFocus] = useState<string | null>(() => takeSecretFocus());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  const load = useCallback(async () => {
    try {
      setList(await request<SecretsList>({ type: "secrets.list" }));
    } catch (e) {
      toast.error((e as Error).message || "Couldn't load secrets");
    }
  }, []);

  useEffect(() => {
    void load();
    return onSecretsChanged(() => void load());
  }, [load]);

  useEffect(() => {
    const onFocus = (e: Event) => {
      takeSecretFocus();
      setFocus((e as CustomEvent<string | null>).detail);
    };
    window.addEventListener(SECRET_FOCUS_EVENT, onFocus);
    return () => window.removeEventListener(SECRET_FOCUS_EVENT, onFocus);
  }, []);

  // Scroll to the secret a chip or toast pointed at, and mark it for a moment.
  useEffect(() => {
    if (!focus || !list) return;
    const el = document.querySelector(`[data-secret-id="${CSS.escape(focus)}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    const t = setTimeout(() => setFocus(null), 2500);
    return () => clearTimeout(t);
  }, [focus, list]);

  useEffect(() => {
    const all = timers.current;
    return () => {
      for (const t of all.values()) clearTimeout(t);
    };
  }, []);

  const hide = (id: string) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setShown(({ [id]: _, ...rest }) => rest);
  };

  const reveal = async (s: SecretInfo) => {
    if (shown[s.id] !== undefined) return hide(s.id);
    try {
      const { value } = await request<{ value: string }>({ type: "secrets.reveal", id: s.id });
      setShown((m) => ({ ...m, [s.id]: value }));
      // Hidden again by itself after 30 seconds.
      timers.current.set(
        s.id,
        setTimeout(() => hide(s.id), 30_000),
      );
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const copy = async (s: SecretInfo) => {
    try {
      const { value } = await request<{ value: string }>({ type: "secrets.reveal", id: s.id });
      await navigator.clipboard.writeText(value);
      toast(`Copied ${s.name}`);
    } catch (e) {
      toast.error((e as Error).message || "Couldn't copy");
    }
  };

  const remove = async (s: SecretInfo) => {
    const ok = await confirmAction({
      title: `Delete ${s.name}?`,
      description:
        "Agents won't have it anymore, and messages that mention it keep only its name. This can't be undone.",
      confirmLabel: "Delete",
      destructive: true,
    });
    if (!ok) return;
    try {
      await request({ type: "secrets.delete", id: s.id });
      hide(s.id);
      toast(`Deleted ${s.name}`);
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  const scopeLabel = (scope: SecretScope) =>
    scope === "all"
      ? "All projects"
      : scope.map((id) => projects[id]?.name ?? "A removed project").join(", ");

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hits = (list?.secrets ?? []).filter(
      (s) =>
        !q ||
        s.name.toLowerCase().includes(q) ||
        s.service.toLowerCase().includes(q) ||
        s.note.toLowerCase().includes(q),
    );
    const by = new Map<string, SecretInfo[]>();
    for (const s of hits) by.set(s.service, [...(by.get(s.service) ?? []), s]);
    return [...by.entries()]
      .sort(([a], [b]) => (a === "Other" ? 1 : b === "Other" ? -1 : a.localeCompare(b)))
      .map(
        ([service, items]) =>
          [service, items.sort((a, b) => a.name.localeCompare(b.name))] as const,
      );
  }, [list, query]);

  if (!list)
    return (
      <div className="flex justify-center px-4 py-8">
        <Spinner className="size-4" />
      </div>
    );

  const total = list.secrets.length;

  return (
    <>
      <Card title="Secrets">
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1 basis-56">
            <div className="text-[13px] font-medium">Keys for your agents</div>
            <div className="mt-0.5 text-xs text-muted-foreground">
              {list.storage} Agents get them as environment variables, by name, and never see them
              in the chat.
            </div>
          </div>
          <div className="ml-auto shrink-0">
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus /> Add secret
            </Button>
          </div>
        </div>
        {list.error && (
          <div className="bg-amber-500/5 px-4 py-3 text-[13px] text-amber-700 dark:text-amber-300">
            {list.error}
          </div>
        )}
        {total > 0 && (
          <div className="px-4 py-2.5">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search by name, service or note"
                aria-label="Search secrets"
                className="h-8 pl-8 text-[13px]"
              />
            </div>
          </div>
        )}
        {total === 0 && (
          <div className="flex items-start gap-3 px-4 py-5">
            <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            <div className="text-[13px] text-muted-foreground">
              <p className="text-foreground">No secrets yet.</p>
              <p className="mt-1">
                Paste an API key or token in a chat and Rig keeps it here instead of in the thread.
                The message shows its name (like <code className="font-mono">$VERCEL_TOKEN</code>),
                the agent gets the key in its environment, and it stays available in every thread
                and after restarts.
              </p>
            </div>
          </div>
        )}
      </Card>

      {groups.map(([service, items]) => (
        <Card key={service} title={service}>
          {items.map((s) => (
            <div
              key={s.id}
              data-secret-id={s.id}
              className={cn(
                "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 transition-colors",
                focus === s.id && "bg-primary/10",
              )}
            >
              <div className="min-w-0 flex-1 basis-64">
                <div className="flex min-w-0 items-center gap-1.5">
                  <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
                  <span className="truncate font-mono text-[13px] font-medium">{s.name}</span>
                </div>
                {s.note && (
                  <div className="mt-0.5 truncate text-xs text-foreground/80">{s.note}</div>
                )}
                {shown[s.id] !== undefined && (
                  <div className="mt-1.5 max-h-32 overflow-auto rounded-md border bg-muted/40 px-2 py-1 font-mono text-xs break-all whitespace-pre-wrap select-all">
                    {shown[s.id]}
                  </div>
                )}
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {scopeLabel(s.scope)} · {SOURCE[s.source]} · Saved {when(s.createdAt)} · Last used{" "}
                  {when(s.lastUsedAt)}
                </div>
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-0.5">
                {list.canReveal && (
                  <>
                    <IconButton
                      label={shown[s.id] !== undefined ? "Hide" : "Reveal for 30 seconds"}
                      onClick={() => void reveal(s)}
                    >
                      {shown[s.id] !== undefined ? <EyeOff /> : <Eye />}
                    </IconButton>
                    <IconButton label="Copy" onClick={() => void copy(s)}>
                      <Copy />
                    </IconButton>
                  </>
                )}
                <IconButton label="Edit" onClick={() => setEditing(s)}>
                  <Pencil />
                </IconButton>
                <IconButton label="Delete" onClick={() => void remove(s)}>
                  <Trash2 />
                </IconButton>
              </div>
            </div>
          ))}
        </Card>
      ))}
      {total > 0 && groups.length === 0 && (
        <p className="px-1 text-[13px] text-muted-foreground">Nothing matches “{query}”.</p>
      )}
      {total > 0 && !list.canReveal && (
        <p className="px-1 text-xs text-muted-foreground">
          Values can only be seen or copied on the computer they're saved on.
        </p>
      )}

      {editing && (
        <SecretEditor
          secret={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

/** Adding a secret, or changing one (name, service, note, value, which projects). */
function SecretEditor({ secret, onClose }: { secret: SecretInfo | null; onClose: () => void }) {
  const projects = useRig((s) => s.projects);
  const projectList = useMemo(
    () => Object.values(projects).sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  const [name, setName] = useState(secret?.name ?? "");
  const [service, setService] = useState(secret?.service ?? "Other");
  const [note, setNote] = useState(secret?.note ?? "");
  const [value, setValue] = useState("");
  const [some, setSome] = useState(secret ? secret.scope !== "all" : false);
  const [picked, setPicked] = useState<string[]>(
    secret && secret.scope !== "all" ? secret.scope : [],
  );
  const [busy, setBusy] = useState(false);
  const services = SECRET_SERVICES.some((s) => s.service === service)
    ? SECRET_SERVICES
    : [...SECRET_SERVICES, { service, name: "" }];

  const pickService = (next: string) => {
    // The usual name for it, unless one was already typed.
    const before = SECRET_SERVICES.find((s) => s.service === service)?.name ?? "";
    const suggested = SECRET_SERVICES.find((s) => s.service === next)?.name ?? "";
    if (suggested && (!name || name === before)) setName(suggested);
    setService(next);
  };

  const cleanName = name
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_");
  const nameOk = /^[A-Z][A-Z0-9_]{1,63}$/.test(cleanName);
  const scopeOk = !some || picked.length > 0;
  const canSave = nameOk && scopeOk && (secret ? true : value.length > 0) && !busy;

  const save = async () => {
    setBusy(true);
    const scope: SecretScope = some ? picked : "all";
    try {
      if (secret)
        await request({
          type: "secrets.update",
          id: secret.id,
          name: cleanName,
          service,
          note,
          scope,
          ...(value ? { value } : {}),
        });
      else await request({ type: "secrets.create", name: cleanName, service, note, value, scope });
      toast(secret ? `Saved ${cleanName}` : `Added ${cleanName}`);
      onClose();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{secret ? `Edit ${secret.name}` : "Add a secret"}</DialogTitle>
          <DialogDescription>
            Agents get it as an environment variable with this name. It stays on this computer.
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSave) void save();
          }}
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <span id="secret-service" className="block text-xs font-medium">
                Service
              </span>
              <Select value={service} onValueChange={pickService}>
                <SelectTrigger size="sm" className="w-full" aria-labelledby="secret-service">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {services.map((s) => (
                    <SelectItem key={s.service} value={s.service}>
                      {s.service}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <label className="block space-y-1">
              <span className="text-xs font-medium">Name</span>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="VERCEL_TOKEN"
                spellCheck={false}
                autoCapitalize="characters"
                className="h-8 font-mono text-[13px]"
              />
            </label>
          </div>
          {name && !nameOk && (
            <p className="text-xs text-amber-700 dark:text-amber-300">
              Letters, digits and underscores, starting with a letter.
            </p>
          )}
          <div className="space-y-1">
            <span id="secret-value" className="block text-xs font-medium">
              Value{secret ? " (leave empty to keep the saved one)" : ""}
            </span>
            <Textarea
              aria-labelledby="secret-value"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder={secret ? "Unchanged" : "Paste the key, token or JSON"}
              spellCheck={false}
              autoComplete="off"
              rows={3}
              className="font-mono text-xs"
            />
          </div>
          <label className="block space-y-1">
            <span className="text-xs font-medium">Note</span>
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="What it's for (optional)"
              className="h-8 text-[13px]"
            />
          </label>
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium">Projects</span>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={some ? "some" : "all"}
                onValueChange={(v) => v && setSome(v === "some")}
              >
                <ToggleGroupItem value="all" className="px-2 text-xs">
                  All projects
                </ToggleGroupItem>
                <ToggleGroupItem value="some" className="px-2 text-xs">
                  Only some
                </ToggleGroupItem>
              </ToggleGroup>
            </div>
            {some && (
              <div className="max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                {projectList.length === 0 && (
                  <p className="text-xs text-muted-foreground">No projects yet.</p>
                )}
                {projectList.map((p) => (
                  <label key={p.id} className="flex items-center gap-2 text-[13px]">
                    <Checkbox
                      checked={picked.includes(p.id)}
                      onCheckedChange={(on) =>
                        setPicked((cur) =>
                          on ? [...new Set([...cur, p.id])] : cur.filter((x) => x !== p.id),
                        )
                      }
                    />
                    <span className="truncate">{p.name}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSave}>
              {busy && <Spinner className="size-3" />}
              {secret ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
