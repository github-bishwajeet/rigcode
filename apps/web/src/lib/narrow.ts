import { useSyncExternalStore } from "react";
import { desktop } from "./desktop";
import { mobile, web } from "./native";
import { isPopOutWindow } from "./pop-out-params";
import { useSettings } from "./settings";

const isMacDesktop = desktop?.platform === "darwin";

/** Below this width Rig uses its phone layout (drawer sidebar, full-screen panels). */
const QUERY = "(max-width: 767px)";

const media = typeof window !== "undefined" ? window.matchMedia(QUERY) : null;

// Rig on the web goes by the window's width like the desktop app: the full layout on a
// computer, the phone layout on a phone.
export const isNarrow = () => (mobile && !web) || !!media?.matches;

/** True in the phone app and in windows narrower than a tablet. */
export function useNarrow() {
  return useSyncExternalStore(
    (fn) => {
      media?.addEventListener("change", fn);
      return () => media?.removeEventListener("change", fn);
    },
    isNarrow,
    isNarrow,
  );
}

/** Focus mode is on and applies here (the phone layout keeps its drawer). */
export function useFocusMode() {
  const focus = useSettings((s) => s.focus);
  const narrow = useNarrow();
  return focus && !narrow;
}

/**
 * macOS desktop app, with this pane's title bar starting at the window's left edge (a pop-out
 * window, Focus mode, or the narrow layout without the sidebar): it must leave room for the
 * window buttons.
 */
export function useMacInset() {
  const narrow = useNarrow();
  const focus = useFocusMode();
  return isMacDesktop && (narrow || focus || isPopOutWindow());
}
