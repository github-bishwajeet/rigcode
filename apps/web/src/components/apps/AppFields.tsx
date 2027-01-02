import type { AppField } from "@rigcode/contracts";
import { cn } from "@/lib/utils";

const INPUT =
  "w-full rounded-md border bg-background px-2.5 py-1.5 text-sm text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/40";

/** The fields of a sign-in or an action's form. */
export function AppFields({
  fields,
  values,
  onChange,
  onSubmit,
}: {
  fields: AppField[];
  values: Record<string, string>;
  onChange: (values: Record<string, string>) => void;
  onSubmit?: () => void;
}) {
  return (
    <div className="space-y-3">
      {fields.map((f, i) => {
        const id = `app-field-${f.key}`;
        const value = values[f.key] ?? "";
        const set = (v: string) => onChange({ ...values, [f.key]: v });
        return (
          <div key={f.key} className="space-y-1">
            <label htmlFor={id} className="flex items-baseline gap-1.5 text-xs font-medium">
              {f.label}
              {f.optional && <span className="font-normal text-muted-foreground">optional</span>}
            </label>
            {f.kind === "textarea" ? (
              <textarea
                id={id}
                value={value}
                rows={4}
                placeholder={f.placeholder}
                onChange={(e) => set(e.target.value)}
                className={cn(INPUT, "resize-y")}
              />
            ) : (
              <input
                id={id}
                // biome-ignore lint/a11y/noAutofocus: the form just opened for this
                autoFocus={i === 0}
                type={f.secret ? "password" : f.kind === "datetime" ? "datetime-local" : "text"}
                autoComplete="off"
                spellCheck={false}
                value={value}
                placeholder={f.placeholder}
                onChange={(e) => set(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && onSubmit) {
                    e.preventDefault();
                    onSubmit();
                  }
                }}
                className={INPUT}
              />
            )}
            {f.help && <p className="text-2xs text-muted-foreground">{f.help}</p>}
          </div>
        );
      })}
    </div>
  );
}

/** Starting values of a form: each field's default. */
export function defaults(fields: AppField[] | undefined): Record<string, string> {
  return Object.fromEntries((fields ?? []).map((f) => [f.key, f.value ?? ""]));
}
