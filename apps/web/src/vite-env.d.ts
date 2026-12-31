/// <reference types="vite/client" />

/** App version from apps/web/package.json, injected by Vite. */
declare const __RIG_VERSION__: string;

interface ImportMetaEnv {
  /** "1" in the Rig on the web build (app.rig.jeetstack.com). */
  readonly VITE_RIG_WEB?: string;
}
