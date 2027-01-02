import type {
  AppAction,
  AppActionResult,
  AppCatalogEntry,
  AppItem,
  AppViewResult,
} from "@rigcode/contracts";
import {
  ArrowLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  RefreshCwIcon,
  SearchIcon,
  SparklesIcon,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { request } from "../../lib/connection";
import { prefillComposer } from "../../lib/shortcuts";
import { confirmAction } from "../confirm";
import { AppFields, defaults } from "./AppFields";
import { AppMark } from "./AppMark";

/** A nested list opened from an item (a Figma file's comments…). */
type Level = { view: string; parent?: string; title?: string };

type Form = { action: AppAction; item?: AppItem; values: Record<string, string> };

const TONE: Record<NonNullable<NonNullable<AppItem["badge"]>["tone"]>, string> = {
  neutral: "bg-muted text-muted-foreground",
  good: "bg-emerald-500/12 text-emerald-600 dark:text-emerald-400",
  warn: "bg-amber-500/12 text-amber-600 dark:text-amber-400",
  bad: "bg-red-500/12 text-red-600 dark:text-red-400",
};

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One app's window: its lists, what each item can do, and "Ask agent" to hand one over. */
export function AppDialog({
  app,
  open,
  onOpenChange,
}: {
  app: AppCatalogEntry;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const top = app.views.filter((v) => !v.nested);
  const [stack, setStack] = useState<Level[]>([{ view: top[0]?.id ?? "" }]);
  const level = stack[stack.length - 1] ?? { view: "" };
  const view = app.views.find((v) => v.id === level.view);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [result, setResult] = useState<AppViewResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [form, setForm] = useState<Form | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const load = useCallback(async () => {
    if (!level.view) return;
    setLoading(true);
    setError(null);
    try {
      setResult(
        await request<AppViewResult>({
          type: "apps.view",
          app: app.id,
          view: level.view,
          ...(debounced ? { query: debounced } : {}),
          ...(level.parent ? { parent: level.parent } : {}),
        }),
      );
    } catch (e) {
      setResult(null);
      setError(errText(e));
    } finally {
      setLoading(false);
    }
  }, [app.id, level.view, level.parent, debounced]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const go = (next: Level[]) => {
    setStack(next);
    setQuery("");
    setDebounced("");
    setResult(null);
    setForm(null);
  };

  const askAgent = async (item: AppItem) => {
    setBusy(`${item.id}:context`);
    try {
      const { text } = await request<{ text: string }>({
        type: "apps.context",
        app: app.id,
        id: item.id,
      });
      prefillComposer(`From ${app.label}:\n\n${text}\n\n`);
      onOpenChange(false);
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  };

  const run = async (
    action: AppAction,
    item: AppItem | undefined,
    input?: Record<string, string>,
  ) => {
    if (action.fields?.length && !input) {
      setForm({ action, item, values: defaults(action.fields) });
      return;
    }
    if (
      action.confirm &&
      !(await confirmAction({
        title: action.label,
        description: action.confirm,
        confirmLabel: action.label,
        destructive: action.destructive,
      }))
    )
      return;
    setBusy(`${item?.id ?? ""}:${action.id}`);
    try {
      const r = await request<AppActionResult>({
        type: "apps.action",
        app: app.id,
        action: action.id,
        // A header action in a nested list is about the item that list belongs to.
        ...(item ? { id: item.id } : level.parent ? { id: level.parent } : {}),
        ...(input ? { input } : {}),
      });
      toast.success(r.message);
      setForm(null);
      if (r.url) window.open(r.url, "_blank", "noopener,noreferrer");
      if (item && (r.removed || r.item))
        setResult(
          (cur) =>
            cur && {
              ...cur,
              items: r.removed
                ? cur.items.filter((i) => i.id !== item.id)
                : cur.items.map((i) => (i.id === item.id && r.item ? r.item : i)),
            },
        );
      else void load();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(40rem,calc(100dvh-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl">
        <DialogHeader className="gap-1 border-b px-5 pt-4 pb-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-base">
            {stack.length > 1 && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Back"
                onClick={() => go(stack.slice(0, -1))}
              >
                <ArrowLeftIcon />
              </Button>
            )}
            <AppMark id={app.id} />
            <span className="truncate">{stack.length > 1 ? level.title : app.label}</span>
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
            {stack.length === 1 && top.length > 1 ? (
              <span className="flex flex-wrap gap-1">
                {top.map((v) => (
                  <button
                    key={v.id}
                    type="button"
                    onClick={() => go([{ view: v.id }])}
                    className={cn(
                      "rounded-md px-2 py-1 font-medium transition-colors",
                      v.id === level.view
                        ? "bg-foreground/8 text-foreground"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {v.label}
                  </button>
                ))}
              </span>
            ) : (
              <span>{view?.label}</span>
            )}
            <span className="ml-auto flex items-center gap-2">
              {view?.actions?.map((a) => (
                <Button
                  key={a.id}
                  size="xs"
                  variant="outline"
                  onClick={() => void run(a, undefined)}
                >
                  {a.label}
                </Button>
              ))}
              {view?.searchable && (
                <span className="relative">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2 size-3 -translate-y-1/2 text-muted-foreground" />
                  <input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={view.placeholder ?? "Search"}
                    aria-label={view.placeholder ?? "Search"}
                    className="h-7 w-40 rounded-md border bg-background pr-2 pl-6 text-xs text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
                  />
                </span>
              )}
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Refresh"
                disabled={loading}
                onClick={() => void load()}
              >
                <RefreshCwIcon className={cn(loading && "animate-spin")} />
              </Button>
            </span>
          </DialogDescription>
        </DialogHeader>

        {form && !form.item && (
          <ActionForm form={form} busy={!!busy} onChange={setForm} onRun={run} />
        )}

        <div className="min-h-0 flex-1 overflow-y-auto">
          {error ? (
            <div className="space-y-2 px-5 py-6 text-sm">
              <p className="text-destructive">{error}</p>
              <Button size="xs" variant="outline" onClick={() => void load()}>
                Try again
              </Button>
            </div>
          ) : !result ? (
            <div className="flex items-center gap-2 px-5 py-6 text-xs text-muted-foreground">
              <Spinner className="size-3.5" /> Loading…
            </div>
          ) : result.items.length === 0 ? (
            <p className="px-5 py-6 text-sm text-muted-foreground">
              {result.note ?? (debounced ? `Nothing matches "${debounced}".` : "Nothing here.")}
            </p>
          ) : (
            <ul className="divide-y">
              {result.items.map((item) => (
                <li key={item.id} className="group/item px-5 py-2.5">
                  <div className="flex items-start gap-3">
                    <button
                      type="button"
                      disabled={!item.opens}
                      onClick={() =>
                        item.opens &&
                        go([
                          ...stack,
                          { view: item.opens.view, parent: item.id, title: item.title },
                        ])
                      }
                      className="min-w-0 flex-1 text-left disabled:cursor-default"
                    >
                      <span className="flex items-center gap-2">
                        {item.badge && (
                          <span
                            className={cn(
                              "shrink-0 rounded px-1.5 py-px text-2xs font-medium",
                              TONE[item.badge.tone ?? "neutral"],
                            )}
                          >
                            {item.badge.text}
                          </span>
                        )}
                        <span className="truncate text-[13px] font-medium">{item.title}</span>
                        {item.opens && (
                          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        )}
                      </span>
                      {item.subtitle && (
                        <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
                          {item.subtitle}
                        </span>
                      )}
                      {!!item.meta?.length && (
                        <span className="mt-0.5 block truncate text-2xs text-muted-foreground/80">
                          {item.meta.join(" · ")}
                        </span>
                      )}
                    </button>
                    <span className="flex shrink-0 items-center gap-1">
                      {item.context && (
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={busy === `${item.id}:context`}
                          onClick={() => void askAgent(item)}
                        >
                          {busy === `${item.id}:context` ? <Spinner /> : <SparklesIcon />}
                          Ask agent
                        </Button>
                      )}
                      {item.actions?.map((a) => (
                        <Button
                          key={a.id}
                          size="xs"
                          variant={a.destructive ? "destructive" : "outline"}
                          disabled={busy === `${item.id}:${a.id}`}
                          onClick={() => void run(a, item)}
                        >
                          {busy === `${item.id}:${a.id}` && <Spinner />}
                          {a.label}
                        </Button>
                      ))}
                      {item.url && (
                        <Button asChild size="icon-xs" variant="ghost" aria-label="Open">
                          <a href={item.url} target="_blank" rel="noreferrer">
                            <ExternalLinkIcon />
                          </a>
                        </Button>
                      )}
                    </span>
                  </div>
                  {form?.item?.id === item.id && (
                    <ActionForm form={form} busy={!!busy} onChange={setForm} onRun={run} inline />
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ActionForm({
  form,
  busy,
  onChange,
  onRun,
  inline,
}: {
  form: Form;
  busy: boolean;
  onChange: (form: Form | null) => void;
  onRun: (action: AppAction, item: AppItem | undefined, input: Record<string, string>) => void;
  inline?: boolean;
}) {
  const submit = () => onRun(form.action, form.item, form.values);
  return (
    <div
      className={cn("space-y-3 bg-muted/30 p-4", inline ? "mt-2 rounded-lg border" : "border-b")}
    >
      <p className="text-sm font-medium">{form.action.label}</p>
      <AppFields
        fields={form.action.fields ?? []}
        values={form.values}
        onChange={(values) => onChange({ ...form, values })}
        onSubmit={submit}
      />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => onChange(null)}>
          Cancel
        </Button>
        <Button size="sm" disabled={busy} onClick={submit}>
          {busy && <Spinner />}
          {form.action.label}
        </Button>
      </div>
    </div>
  );
}
