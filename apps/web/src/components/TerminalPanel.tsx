import type { TerminalInfo } from "@rigcode/contracts";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { RotateCw, SquareTerminal, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { onTerminal, request } from "../lib/connection";
import { useSettings } from "../lib/settings";
import { showToast } from "../store";
import { IconButton } from "./IconButton";

const HEIGHT_KEY = "rig.terminalHeight";

const DARK = {
  background: "#0a0a0a",
  foreground: "#e5e5e5",
  cursor: "#e5e5e5",
  selectionBackground: "#ffffff33",
  black: "#1c1c1f",
  brightBlack: "#6b6b73",
};
const LIGHT = {
  background: "#fafafa",
  foreground: "#1c1c1f",
  cursor: "#1c1c1f",
  selectionBackground: "#00000022",
  black: "#1c1c1f",
  brightBlack: "#6b6b73",
};

function isDark() {
  return document.documentElement.classList.contains("dark");
}

/**
 * A real shell for the thread, in the folder its agent works in. It keeps running when the panel
 * closes; reopening shows its scrollback. Drag the top edge to resize.
 */
export function TerminalPanel(props: { projectId: string; threadId: string; onClose: () => void }) {
  const { projectId, threadId, onClose } = props;
  const host = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(() => Number(localStorage.getItem(HEIGHT_KEY)) || 260);
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [exited, setExited] = useState<number | null | undefined>(undefined);
  const [generation, setGeneration] = useState(0);
  const theme = useSettings((s) => s.theme);
  const termRef = useRef<Terminal | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: generation restarts the shell
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const term = new Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, "JetBrains Mono", monospace',
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: false,
      theme: isDark() ? DARK : LIGHT,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    let id: string | null = null;
    let off = () => {};
    let disposed = false;

    void request<TerminalInfo & { buffer: string }>({
      type: "terminal.open",
      projectId,
      threadId,
      cols: term.cols,
      rows: term.rows,
    })
      .then((t) => {
        if (disposed) return;
        id = t.id;
        setInfo(t);
        setExited(undefined);
        if (t.buffer) term.write(t.buffer);
        off = onTerminal(t.id, (msg) => {
          if (msg.type === "terminal.output") term.write(msg.data);
          else setExited(msg.code);
        });
        term.focus();
      })
      .catch((err) => showToast((err as Error).message));

    const input = term.onData((data) => {
      if (id) void request({ type: "terminal.input", id, data }).catch(() => {});
    });
    const observer = new ResizeObserver(() => {
      fit.fit();
      if (id)
        void request({ type: "terminal.resize", id, cols: term.cols, rows: term.rows }).catch(
          () => {},
        );
    });
    observer.observe(el);
    return () => {
      disposed = true;
      off();
      input.dispose();
      observer.disconnect();
      term.dispose();
      termRef.current = null;
    };
  }, [projectId, threadId, generation]);

  // Follow the app theme.
  // biome-ignore lint/correctness/useExhaustiveDependencies: theme drives the class isDark reads
  useEffect(() => {
    const t = requestAnimationFrame(() => {
      if (termRef.current) termRef.current.options.theme = isDark() ? DARK : LIGHT;
    });
    return () => cancelAnimationFrame(t);
  }, [theme]);

  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const startY = e.clientY;
    const start = height;
    const move = (ev: PointerEvent) => {
      const next = Math.min(Math.max(start + startY - ev.clientY, 120), window.innerHeight * 0.75);
      setHeight(next);
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setHeight((h) => {
        localStorage.setItem(HEIGHT_KEY, String(Math.round(h)));
        return h;
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const restart = () => {
    if (info) void request({ type: "terminal.close", id: info.id }).catch(() => {});
    setGeneration((g) => g + 1);
  };

  return (
    <div className="relative flex shrink-0 flex-col border-t bg-background" style={{ height }}>
      <hr
        aria-label="Resize terminal"
        onPointerDown={startDrag}
        className="absolute inset-x-0 -top-1 z-10 m-0 h-2 cursor-row-resize border-0 bg-transparent"
      />
      <div className="flex h-8 shrink-0 items-center gap-2 px-3 text-xs text-muted-foreground">
        <SquareTerminal className="size-3.5" />
        <span className="font-medium text-foreground/90">Terminal</span>
        {info && <span className="truncate font-mono text-2xs">{info.cwd}</span>}
        {exited !== undefined && (
          <span className="shrink-0 text-amber-700 dark:text-amber-300">
            {exited === null ? "closed" : `exited (${exited})`}
          </span>
        )}
        <span className="ml-auto flex items-center gap-0.5">
          <IconButton label="Restart shell" size="icon-xs" onClick={restart}>
            <RotateCw />
          </IconButton>
          <IconButton label="Hide terminal (it keeps running)" size="icon-xs" onClick={onClose}>
            <X />
          </IconButton>
        </span>
      </div>
      <div ref={host} className="min-h-0 flex-1 px-3 pb-2" />
    </div>
  );
}
