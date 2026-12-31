"use client";

import {
  Activity as ActivityIcon,
  Bot,
  Boxes,
  BrushCleaning,
  ChartColumn,
  Focus,
  FolderPlus,
  GitBranch,
  GraduationCap,
  MessageSquare,
  MessageSquarePlus,
  Newspaper,
  PanelLeft,
  PanelTopOpen,
  Rocket,
  Settings,
  SquareTerminal,
  Wifi,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@/components/ui/command";
import { request } from "../lib/connection";
import { mobile } from "../lib/native";
import { popOutThread } from "../lib/pop-out";
import { createThread } from "../lib/providers";
import { setSetting, settings } from "../lib/settings";
import {
  FOCUS_COMPOSER_EVENT,
  SHIP_EVENT,
  shortcutMod,
  TOGGLE_CHANGES_EVENT,
} from "../lib/shortcuts";
import { toggleSidebar } from "../lib/sidebar-layout";
import { get, selectThread, set, useRig } from "../store";

const mod = typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl";

type Action = {
  id: string;
  label: string;
  hint?: string;
  shortcut?: string;
  Icon: typeof Settings;
  run: () => void | Promise<void>;
};

/** Global command palette (⌘⇧P). ⌘K stays thread search in the sidebar. */
export function CommandPalette() {
  const [open, setOpen] = useState(false);
  const providers = useRig((s) => s.providers);
  const thread = useRig((s) => (s.selectedThreadId ? s.threads[s.selectedThreadId] : undefined));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!shortcutMod(e) || !e.shiftKey || e.altKey) return;
      if (e.key.toLowerCase() !== "p") return;
      e.preventDefault();
      setOpen((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const close = () => setOpen(false);

  const toggleView = (
    view:
      | "agents"
      | "skills"
      | "sync"
      | "usage"
      | "models"
      | "activity"
      | "cleanup"
      | "news"
      | "settings",
  ) => {
    const current = get().view;
    set({ view: current === view ? "thread" : view });
  };

  const actions: Action[] = [
    {
      id: "focus-mode",
      label: settings().focus ? "Leave Focus mode" : "Focus mode",
      shortcut: `${mod}⇧F`,
      Icon: Focus,
      run: () => {
        setSetting("focus", !settings().focus);
      },
    },
    {
      id: "new-thread",
      label: "New thread",
      shortcut: `${mod}N`,
      Icon: MessageSquarePlus,
      run: async () => {
        const projectId = thread?.projectId ?? Object.keys(get().projects)[0];
        if (!projectId) return;
        const t = await createThread(projectId, providers);
        if (t) selectThread(t.id);
      },
    },
    {
      id: "focus-composer",
      label: "Focus composer",
      shortcut: `${mod}L`,
      Icon: MessageSquare,
      run: () => {
        window.dispatchEvent(new CustomEvent(FOCUS_COMPOSER_EVENT));
      },
    },
    {
      id: "sidebar",
      label: "Toggle sidebar",
      shortcut: `${mod}B`,
      Icon: PanelLeft,
      run: () => {
        toggleSidebar();
      },
    },
    {
      id: "terminal",
      label: "Toggle terminal",
      shortcut: `${mod}J`,
      hint: "In the current thread",
      Icon: SquareTerminal,
      run: () => {
        window.dispatchEvent(new CustomEvent("rig:toggle-terminal"));
      },
    },
    {
      id: "changes",
      label: "Toggle Changes",
      shortcut: `${mod}⇧E`,
      hint: "Diff, commit, and Ship",
      Icon: GitBranch,
      run: () => {
        window.dispatchEvent(new CustomEvent(TOGGLE_CHANGES_EVENT));
      },
    },
    {
      id: "ship",
      label: "Ship",
      shortcut: `${mod}⇧↩`,
      hint: "Commit / push / open PR",
      Icon: Rocket,
      run: () => {
        window.dispatchEvent(new CustomEvent(SHIP_EVENT));
      },
    },
    {
      id: "pop-out",
      label: "Pop out thread",
      hint: "Desktop only — separate window",
      Icon: PanelTopOpen,
      run: async () => {
        const id = thread?.id ?? get().selectedThreadId;
        if (!id) return;
        await popOutThread({ threadId: id });
      },
    },
    {
      id: "agents",
      label: "Agents",
      shortcut: `${mod}⇧A`,
      Icon: Bot,
      run: () => {
        toggleView("agents");
      },
    },
    {
      id: "sync",
      label: "Sync",
      shortcut: `${mod}⇧S`,
      Icon: FolderPlus,
      run: () => {
        toggleView("sync");
      },
    },
    {
      id: "usage",
      label: "Usage",
      shortcut: `${mod}U`,
      Icon: ChartColumn,
      run: () => {
        toggleView("usage");
      },
    },
    // Local models are set up on the computer, so the phone app doesn't offer them.
    ...(mobile
      ? []
      : [
          {
            id: "models",
            label: "Local models",
            Icon: Boxes,
            run: () => {
              toggleView("models");
            },
          },
        ]),
    {
      id: "activity",
      label: "Activity",
      Icon: ActivityIcon,
      run: () => {
        toggleView("activity");
      },
    },
    {
      id: "skills",
      label: "Skills for agents",
      Icon: GraduationCap,
      run: () => {
        toggleView("skills");
      },
    },
    {
      id: "cleanup",
      label: "Clean up disk space",
      Icon: BrushCleaning,
      run: () => {
        toggleView("cleanup");
      },
    },
    {
      id: "news",
      label: "News and platform status",
      Icon: Newspaper,
      run: () => {
        toggleView("news");
      },
    },
    {
      id: "settings",
      label: "Settings",
      shortcut: `${mod},`,
      Icon: Settings,
      run: () => {
        toggleView("settings");
      },
    },
    {
      id: "mobile",
      label: "Mobile pairing",
      hint: "Settings → Mobile",
      Icon: Wifi,
      run: () => {
        try {
          localStorage.setItem("rig.settings.tab", "mobile");
        } catch {}
        set({ view: "settings" });
      },
    },
    {
      id: "stop",
      label: "Stop the agent",
      shortcut: `${mod}.`,
      Icon: SquareTerminal,
      run: async () => {
        if (thread?.status !== "running") return;
        await request({ type: "turn.interrupt", threadId: thread.id });
      },
    },
  ];

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Commands"
      description="Run a Rig command"
    >
      <Command>
        <CommandInput placeholder="Type a command…" />
        <CommandList>
          <CommandEmpty>No matching command.</CommandEmpty>
          <CommandGroup heading="Actions">
            {actions.map((a) => (
              <CommandItem
                key={a.id}
                value={`${a.label} ${a.hint ?? ""} ${a.id}`}
                onSelect={() => {
                  close();
                  void a.run();
                }}
              >
                <a.Icon />
                <span className="truncate">{a.label}</span>
                {a.hint ? (
                  <span className="truncate text-xs text-muted-foreground">{a.hint}</span>
                ) : null}
                {a.shortcut ? <CommandShortcut>{a.shortcut}</CommandShortcut> : null}
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
