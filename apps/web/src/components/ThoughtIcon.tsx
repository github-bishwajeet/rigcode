import { cn } from "@/lib/utils";

/**
 * Rig's mark for an agent's reasoning: a thought trail, three dots rising and growing like the
 * tail of a thought bubble. They fade in from soft to solid, and light up one after another when
 * the "Thinking" row is hovered (see .rig-thought in index.css).
 */
export function ThoughtIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden
      className={cn("rig-thought shrink-0", className)}
    >
      <circle cx="3" cy="12.5" r="1.6" opacity="0.45" />
      <circle cx="7.4" cy="8.6" r="2.1" opacity="0.7" />
      <circle cx="12.3" cy="4.2" r="2.7" />
    </svg>
  );
}
