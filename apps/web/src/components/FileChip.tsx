import { documentExt } from "@rigcode/contracts";
import { FileSpreadsheet, FileText, Presentation, X } from "lucide-react";
import { cn } from "@/lib/utils";

function FileIcon({ name }: { name: string }) {
  const ext = documentExt(name);
  if (ext && ["xls", "xlsx", "ods", "csv", "tsv"].includes(ext)) return <FileSpreadsheet />;
  if (ext && ["ppt", "pptx", "odp"].includes(ext)) return <Presentation />;
  return <FileText />;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A document attached to a message: in the composer (removable) or in the thread. */
export function FileChip({
  name,
  size,
  onRemove,
  className,
}: {
  name: string;
  size?: number;
  onRemove?: () => void;
  className?: string;
}) {
  return (
    <span
      title={name}
      className={cn(
        "inline-flex h-9 max-w-56 min-w-0 items-center gap-2 rounded-lg border bg-card/60 pr-1.5 pl-2.5 text-xs text-foreground [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
        !onRemove && "pr-2.5",
        className,
      )}
    >
      <FileIcon name={name} />
      <span className="min-w-0 truncate font-medium">{name}</span>
      {size !== undefined && (
        <span className="shrink-0 text-muted-foreground tabular-nums">{formatSize(size)}</span>
      )}
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${name}`}
          onClick={onRemove}
          className="ml-0.5 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground [&_svg]:size-3.5"
        >
          <X />
        </button>
      )}
    </span>
  );
}
