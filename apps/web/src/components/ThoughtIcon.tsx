import { cn } from "@/lib/utils";

/** Outer ring of the 3×3 grid, clockwise from the top left: the path the light travels. */
const RING: [number, number][] = [
  [0, 0],
  [1, 0],
  [2, 0],
  [2, 1],
  [2, 2],
  [1, 2],
  [0, 2],
  [0, 1],
];
const CELL = 4;
const STEP = 6; // cell plus gap, in a 16 by 16 box

/**
 * Rig's thinking mark: a 3×3 grid of blocks in the wordmark's stamped style. While an agent works
 * a light runs around the ring, lit in Rig blue and fading behind it, round a steady core, like
 * a small processor busy at work. Still, it rests with the top corner lit; on a finished
 * "Thought" row it plays when hovered while closed (see .rig-think in index.css).
 */
export function ThoughtIcon({
  active = false,
  className,
}: {
  active?: boolean;
  className?: string;
}) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      className={cn("rig-think shrink-0", active && "rig-think-on", className)}
    >
      <rect className="rig-think-core" x={STEP} y={STEP} width={CELL} height={CELL} rx={0.9} />
      {RING.map(([cx, cy], i) => (
        <rect
          key={`${cx}${cy}`}
          className="rig-think-cell"
          style={{ "--i": i } as React.CSSProperties}
          x={cx * STEP}
          y={cy * STEP}
          width={CELL}
          height={CELL}
          rx={0.9}
        />
      ))}
    </svg>
  );
}
