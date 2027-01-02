import type { ApprovalMode, ProviderId } from "@rigcode/contracts";
import { FolderOpen, Monitor, Moon, RotateCw, Sun } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { activeComputer } from "../lib/computers";
import { crashAskAvailable } from "../lib/crash";
import { desktop, type UpdateState, type WriterStatus } from "../lib/desktop";
import { hasNative, mobile, nativeVersion, thisDevice, web } from "../lib/native";
import { displayName } from "../lib/providers";
import {
  type Look,
  notificationsAllowed,
  setSetting,
  type Theme,
  type UserMessageSide,
  useSettings,
} from "../lib/settings";
import { SHORTCUTS } from "../lib/shortcuts";
import { listSpeechVoices, speakText } from "../lib/speech";
import { restartToUpdate } from "../lib/update";
import { usageCountsAvailable } from "../lib/usage";
import { set, useRig } from "../store";
import { AccountSettings } from "./AccountSettings";
import { CloudSettings } from "./CloudSettings";
import { IntegrationsSettings } from "./IntegrationsSettings";
import { MobileSettings } from "./MobileSettings";
import { ComputersSettings, PhoneAccountSettings } from "./mobile/PhoneSettings";
import { ProviderIcon } from "./ProviderIcon";
import { SecretsSettings } from "./SecretsSettings";

const REPORT_URL = "https://github.com/github-bishwajeet/rigcode/issues/new/choose";
const SUPPORT_MAIL = "mailto:support@jeetstack.com";
const PRIVACY_URL = "https://rig.jeetstack.com/privacy";
const TERMS_URL = "https://rig.jeetstack.com/terms";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mb-8">
      <h2 className="mb-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        {title}
      </h2>
      <div data-rig="card" className="divide-y rounded-xl border bg-card/60">
        {children}
      </div>
    </section>
  );
}

/** A setting: its name and hint on the left, its control on the right. Long hints share the
 * line with the control; a wide control that can't fit drops to its own line, still on the right. */
function Row(props: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
      <div className="min-w-0 flex-1 basis-56">
        <div className="text-[13px] font-medium">{props.label}</div>
        {props.hint && <div className="mt-0.5 text-xs text-muted-foreground">{props.hint}</div>}
      </div>
      <div className="ml-auto shrink-0">{props.children}</div>
    </div>
  );
}

/**
 * A Rig button by the text cursor in any app's text field: it reads what's around the field and
 * writes the reply, follow-up or message (apps/desktop/src/writer.ts).
 */
function WritingHelpSettings() {
  const providers = useRig((st) => st.providers);
  const [status, setStatus] = useState<WriterStatus | null>(null);
  useEffect(() => {
    const w = desktop?.writer;
    if (!w) return;
    void w.status().then(setStatus);
    return w.onChange(setStatus);
  }, []);
  const w = desktop?.writer;
  if (!w || !status) return null;
  if (!status.supported)
    return (
      <div className="px-4 py-3 text-xs text-muted-foreground">
        Writing help works on macOS and Windows.
      </div>
    );
  const update = (next: Parameters<typeof w.update>[0]) => void w.update(next).then(setStatus);
  const mac = desktop?.platform === "darwin";
  return (
    <>
      <Row
        label="Write in any app"
        hint={`A small Rig button shows by text fields in other apps, and by text you select. Click it, or press ${status.shortcut}: your agent reads what's on screen and writes the reply, follow-up or message into the field. Notes in the field ("no, offer Monday") get written up; selected text in a field gets rewritten; selected text anywhere else gets a reply to copy. Undo takes it back.`}
      >
        <Switch
          checked={status.settings.enabled}
          onCheckedChange={(on) => update({ enabled: on })}
        />
      </Row>
      {status.settings.enabled && mac && !status.trusted && (
        <div className="space-y-2 bg-amber-500/5 px-4 py-3 text-[13px]">
          <p>
            macOS needs to let Rig see and type into other apps: turn Rig on in System Settings →
            Privacy & Security → Accessibility.
          </p>
          <Button size="sm" variant="outline" onClick={() => void w.permission()}>
            Open Accessibility settings
          </Button>
        </div>
      )}
      {status.settings.enabled && (
        <Row
          label="Agent"
          hint="Who writes. It gets only the text on screen: no tools, files or commands."
        >
          <Select
            value={status.settings.provider ?? "auto"}
            onValueChange={(v) =>
              update({ provider: v === "auto" ? null : (v as ProviderId), model: null })
            }
          >
            <SelectTrigger size="sm" className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">The first one set up</SelectItem>
              {providers.map((p) => (
                <SelectItem key={p.id} value={p.id} disabled={!p.ready}>
                  <ProviderIcon id={p.id} size={14} />
                  {displayName(p, p.id)}
                  {!p.ready && " (not set up)"}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
      )}
      {status.error && <div className="px-4 py-3 text-xs text-destructive">{status.error}</div>}
    </>
  );
}

function ReadAloudSettings() {
  const s = useSettings();
  const [voices, setVoices] = useState(() => listSpeechVoices());

  useEffect(() => {
    if (typeof speechSynthesis === "undefined") return;
    const refresh = () => setVoices(listSpeechVoices());
    refresh();
    speechSynthesis.addEventListener("voiceschanged", refresh);
    return () => speechSynthesis.removeEventListener("voiceschanged", refresh);
  }, []);

  const preview = () => {
    speakText("Hi — this is how Rig will read replies aloud.", {
      voiceURI: s.readAloudVoice,
      rate: s.readAloudRate,
    });
  };

  // The phone app reads with the phone's own voice (Android's WebView has no Web Speech).
  const phone = hasNative();
  if (!phone && typeof speechSynthesis === "undefined") {
    return (
      <Row label="Voice" hint="Read aloud isn't available in this browser.">
        <span className="text-xs text-muted-foreground">Unavailable</span>
      </Row>
    );
  }

  return (
    <>
      {phone ? (
        <Row label="Voice" hint="Change it in your phone's text-to-speech settings.">
          <span className="text-xs text-muted-foreground">Your phone's voice</span>
        </Row>
      ) : (
        <Row
          label="Voice"
          hint="Prefers natural system voices. Pick Enhanced/Premium ones in macOS if you hear a robotic tone."
        >
          <Select
            value={s.readAloudVoice ?? "auto"}
            onValueChange={(v) => setSetting("readAloudVoice", v === "auto" ? null : v)}
          >
            <SelectTrigger size="sm" className="w-56">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Most natural (auto)</SelectItem>
              {voices.map((v) => (
                <SelectItem key={v.voiceURI} value={v.voiceURI}>
                  {v.name}
                  {v.lang ? ` · ${v.lang}` : ""}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Row>
      )}
      <Row label="Speed" hint="A touch slower usually sounds more human.">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={String(s.readAloudRate)}
          onValueChange={(v) => v && setSetting("readAloudRate", Number(v))}
        >
          <ToggleGroupItem value="0.9" className="px-3">
            Slow
          </ToggleGroupItem>
          <ToggleGroupItem value="0.96" className="px-3">
            Natural
          </ToggleGroupItem>
          <ToggleGroupItem value="1.05" className="px-3">
            Fast
          </ToggleGroupItem>
        </ToggleGroup>
      </Row>
      <Row label="Preview">
        <Button variant="outline" size="sm" onClick={preview}>
          Play sample
        </Button>
      </Row>
    </>
  );
}

const SETTINGS_TAB_KEY = "rig.settings.tab";
let openTab: SettingsTab | null = null;
/** Opens Settings on a tab. */
const SETTINGS_TAB_EVENT = "rig:settings-tab";
export function openSettingsTab(tab: SettingsTab) {
  openTab = tab;
  set({ view: "settings" });
  // Settings already open: it switches tabs from this event (and clears openTab).
  window.dispatchEvent(new CustomEvent<SettingsTab>(SETTINGS_TAB_EVENT, { detail: tab }));
}
const SETTINGS_TABS = [
  "general",
  "appearance",
  "account",
  "integrations",
  "secrets",
  "mobile",
  "cloud",
  "shortcuts",
  "about",
] as const;
type SettingsTab = (typeof SETTINGS_TABS)[number];

function loadSettingsTab(): SettingsTab {
  // Phone app before pairing: open on the Mac tab, where the QR scan is.
  if (mobile && !activeComputer()) return "mobile";
  // Asked for from elsewhere (the cloud work notice).
  if (openTab) {
    const t = openTab;
    openTab = null;
    return t;
  }
  try {
    const v = localStorage.getItem(SETTINGS_TAB_KEY);
    if (v && (SETTINGS_TABS as readonly string[]).includes(v)) return v as SettingsTab;
  } catch {}
  return "general";
}

/** What each style looks like, under the Style picker. */
const LOOK_HINTS: Record<Look, string> = {
  current: "Rig's usual look: plain panels with fine borders.",
  airy: "Lighter and rounder, with a softer font, a blue accent and soft shadows.",
  glass: "Like Apple's glass: the sidebar and controls float as glass over the thread.",
};

const mod =
  typeof navigator !== "undefined" && navigator.platform.startsWith("Mac") ? "⌘" : "Ctrl+";

/** Rig's preferences. Stored on this Mac (in the app's local storage). */
export function SettingsPanel() {
  const s = useSettings();
  const providers = useRig((st) => st.providers);
  const server = useRig((st) => st.server);
  const [tab, setTab] = useState<SettingsTab>(loadSettingsTab);
  useEffect(() => {
    const onTab = (e: Event) => {
      openTab = null;
      setTab((e as CustomEvent<SettingsTab>).detail);
    };
    window.addEventListener(SETTINGS_TAB_EVENT, onTab);
    return () => window.removeEventListener(SETTINGS_TAB_EVENT, onTab);
  }, []);

  return (
    <div className="flex-1 overflow-y-auto">
      {/* Wide enough for every tab on one line, without scrolling. */}
      <div className="mx-auto max-w-3xl px-4 py-6 md:px-6 md:py-8">
        <h1 className="text-lg font-semibold">Settings</h1>
        <p className="mt-1 mb-6 text-[13px] text-muted-foreground">
          These apply to new threads and to this {mobile ? thisDevice : "computer"}. Each thread can
          still change its own agent, model and approval mode.
        </p>

        <Tabs
          value={tab}
          onValueChange={(v) => {
            const next = v as SettingsTab;
            setTab(next);
            try {
              localStorage.setItem(SETTINGS_TAB_KEY, next);
            } catch {}
          }}
        >
          <TabsList className="max-w-full flex-nowrap justify-start overflow-x-auto [scrollbar-width:none]">
            <TabsTrigger value="general">General</TabsTrigger>
            <TabsTrigger value="appearance">Appearance</TabsTrigger>
            <TabsTrigger value="account">Account</TabsTrigger>
            <TabsTrigger value="integrations">Integrations</TabsTrigger>
            <TabsTrigger value="secrets">Secrets</TabsTrigger>
            <TabsTrigger value="mobile">{mobile ? "Computer" : "Mobile"}</TabsTrigger>
            {!mobile && <TabsTrigger value="cloud">Cloud</TabsTrigger>}
            {!mobile && <TabsTrigger value="shortcuts">Shortcuts</TabsTrigger>}
            <TabsTrigger value="about">About</TabsTrigger>
          </TabsList>

          <TabsContent value="general">
            <Section title="New threads">
              <Row label="Agent" hint="Who new threads start with.">
                <Select
                  value={s.defaultProvider ?? "last"}
                  onValueChange={(v) =>
                    setSetting("defaultProvider", v === "last" ? null : (v as ProviderId))
                  }
                >
                  <SelectTrigger size="sm" className="w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="last">The last one used</SelectItem>
                    {providers.map((p) => (
                      <SelectItem key={p.id} value={p.id} disabled={!p.ready}>
                        <ProviderIcon id={p.id} size={14} />
                        {displayName(p, p.id)}
                        {!p.ready && " (not set up)"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Row>
              <Row
                label="Approvals"
                hint="Default mode for new threads. Agents may map these differently (see mode picker on each thread)."
              >
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={s.defaultMode}
                  onValueChange={(v) => v && setSetting("defaultMode", v as ApprovalMode)}
                  className="flex flex-wrap justify-end"
                >
                  <ToggleGroupItem value="ask" className="px-2 text-xs">
                    Ask first
                  </ToggleGroupItem>
                  <ToggleGroupItem value="auto_edits" className="px-2 text-xs">
                    Edits only
                  </ToggleGroupItem>
                  <ToggleGroupItem value="auto" className="px-2 text-xs">
                    Auto
                  </ToggleGroupItem>
                  <ToggleGroupItem value="full" className="px-2 text-xs">
                    Full
                  </ToggleGroupItem>
                </ToggleGroup>
              </Row>
              <Row
                label="Save tokens"
                hint="New threads start with the token saver on: the agent reads only what it needs and keeps replies short, with the same model and effort. Each thread has its own switch at the top."
              >
                <Switch
                  checked={s.saveTokens}
                  onCheckedChange={(on) => setSetting("saveTokens", on)}
                />
              </Row>
            </Section>

            {!mobile && (
              <Section title="Notifications">
                <Row
                  label="Notify me"
                  hint="When an agent finishes or needs your approval while Rig isn't the app in front."
                >
                  <Switch
                    checked={s.notify}
                    onCheckedChange={async (on) => {
                      if (on && !(await notificationsAllowed()))
                        toast.error("Notifications are turned off for Rig in System Settings.");
                      setSetting("notify", on);
                    }}
                  />
                </Row>
                <Row label="Play a sound" hint="A short chime with each notification.">
                  <Switch
                    checked={s.sound}
                    disabled={!s.notify}
                    onCheckedChange={(on) => setSetting("sound", on)}
                  />
                </Row>
              </Section>
            )}

            {!mobile && desktop?.writer && (
              <Section title="Writing help">
                <WritingHelpSettings />
              </Section>
            )}
          </TabsContent>

          <TabsContent value="appearance">
            <Section title="Look">
              <Row label="Theme">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={s.theme}
                  onValueChange={(v) => v && setSetting("theme", v as Theme)}
                >
                  <ToggleGroupItem value="dark" className="px-3">
                    <Moon /> Dark
                  </ToggleGroupItem>
                  <ToggleGroupItem value="light" className="px-3">
                    <Sun /> Light
                  </ToggleGroupItem>
                  <ToggleGroupItem value="system" className="px-3">
                    <Monitor /> System
                  </ToggleGroupItem>
                </ToggleGroup>
              </Row>
              <Row label="Style" hint={LOOK_HINTS[s.look]}>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={s.look}
                  onValueChange={(v) => v && setSetting("look", v as Look)}
                >
                  <ToggleGroupItem value="current" className="px-3">
                    Standard
                  </ToggleGroupItem>
                  <ToggleGroupItem value="airy" className="px-3">
                    Airy
                  </ToggleGroupItem>
                  <ToggleGroupItem value="glass" className="px-3">
                    Glass
                  </ToggleGroupItem>
                </ToggleGroup>
              </Row>
              <Row label="Compact" hint="Tighter spacing and smaller text, so more fits on screen.">
                <Switch checked={s.compact} onCheckedChange={(on) => setSetting("compact", on)} />
              </Row>
              <Row
                label="High contrast"
                hint="Stronger text and borders, and a bolder outline on whatever has focus."
              >
                <Switch
                  checked={s.highContrast}
                  onCheckedChange={(on) => setSetting("highContrast", on)}
                />
              </Row>
              {!mobile && (
                <Row
                  label="Focus mode"
                  hint={`Hides the sidebar and the side rail so only the thread is left. Point at the window's left edge or press ${mod}B to bring the sidebar in. ${mod}⇧F turns Focus on and off.`}
                >
                  <Switch checked={s.focus} onCheckedChange={(on) => setSetting("focus", on)} />
                </Row>
              )}
              <Row label="Your messages" hint="Where your chat bubbles sit in a thread.">
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={s.userMessageSide}
                  onValueChange={(v) => v && setSetting("userMessageSide", v as UserMessageSide)}
                >
                  <ToggleGroupItem value="left" className="px-3">
                    Left
                  </ToggleGroupItem>
                  <ToggleGroupItem value="right" className="px-3">
                    Right
                  </ToggleGroupItem>
                </ToggleGroup>
              </Row>
            </Section>

            <Section title="Read aloud">
              <ReadAloudSettings />
            </Section>
          </TabsContent>

          <TabsContent value="account">
            <Section title="Account">
              {mobile ? <PhoneAccountSettings /> : <AccountSettings />}
            </Section>
          </TabsContent>

          <TabsContent value="integrations">
            <IntegrationsSettings />
          </TabsContent>

          <TabsContent value="secrets">
            <SecretsSettings />
          </TabsContent>

          <TabsContent value="mobile">
            {mobile ? (
              <Section title="Your computer">
                <ComputersSettings />
              </Section>
            ) : (
              <Section title="Phone on Wi‑Fi">
                <MobileSettings />
              </Section>
            )}
          </TabsContent>

          <TabsContent value="cloud">
            <Section title="Cloud computer">
              <CloudSettings />
            </Section>
          </TabsContent>

          <TabsContent value="shortcuts">
            <Section title="Keyboard shortcuts">
              {SHORTCUTS.map((k) => (
                <Row key={k.label} label={k.label}>
                  <span className="flex gap-1">
                    {k.keys.map((key) => (
                      <Kbd key={key}>{key}</Kbd>
                    ))}
                  </span>
                </Row>
              ))}
            </Section>
          </TabsContent>

          <TabsContent value="about">
            <Section title="About">
              <Row
                label={
                  mobile
                    ? web
                      ? `Rig on the web ${__RIG_VERSION__}`
                      : `Rig for ${nativeVersion ? "Android" : "phones"}${nativeVersion ? ` ${nativeVersion}` : ""}`
                    : `Rig${server?.version ? ` ${server.version}` : ""}`
                }
                hint={
                  mobile
                    ? server
                      ? `Your computer runs Rig ${server.version}.`
                      : "Connect to your computer to see its version."
                    : "Updates download on their own."
                }
              >
                {desktop?.updates ? <UpdateCheckButton /> : null}
              </Row>
              <Row
                label="Help"
                hint="Report a bug or ask for a feature on GitHub, or write to the maintainer."
              >
                <span className="flex flex-wrap justify-end gap-2">
                  <Button variant="outline" size="sm" asChild>
                    <a href={REPORT_URL} target="_blank" rel="noreferrer">
                      Report a problem
                    </a>
                  </Button>
                  <Button variant="outline" size="sm" asChild>
                    <a href={SUPPORT_MAIL}>Email support</a>
                  </Button>
                </span>
              </Row>
              <Row label="Privacy and terms" hint="What Rig sends, and the terms for its services.">
                <span className="flex flex-wrap justify-end gap-2">
                  <Button variant="outline" size="sm" asChild>
                    <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
                      Privacy
                    </a>
                  </Button>
                  <Button variant="outline" size="sm" asChild>
                    <a href={TERMS_URL} target="_blank" rel="noreferrer">
                      Terms
                    </a>
                  </Button>
                </span>
              </Row>
              {usageCountsAvailable && (
                <Row
                  label="Share anonymous usage counts"
                  hint="Once a day: a random install id, the Rig version, your OS and which agents are ready. Never paths, prompts, code or accounts."
                >
                  <Switch
                    checked={s.usagePing === true}
                    onCheckedChange={(on) => setSetting("usagePing", on)}
                  />
                </Row>
              )}
              {crashAskAvailable && (
                <Row
                  label="Send crash reports"
                  hint="When Rig itself hits an unexpected error: the error and where in Rig's code it happened, with paths, names and keys removed. Never prompts, code or files."
                >
                  <Switch
                    checked={s.crashReports === true}
                    onCheckedChange={(on) => setSetting("crashReports", on)}
                  />
                </Row>
              )}
              {server?.dataDir && !mobile && (
                <Row label="Data folder" hint={server.dataDir}>
                  {desktop?.revealData && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void desktop?.revealData?.()}
                    >
                      <FolderOpen /> Show in Finder
                    </Button>
                  )}
                </Row>
              )}
            </Section>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
}

/** Manual update check: spinner while checking, Restart when a build is staged. */
function UpdateCheckButton() {
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [update, setUpdate] = useState<UpdateState>({ status: "idle" });

  useEffect(() => {
    const api = desktop?.updates;
    if (!api) return;
    void api.state().then((s) => setUpdate(s.state));
    return api.onChange(setUpdate);
  }, []);

  if (update.status === "ready") {
    return (
      <Button
        size="sm"
        disabled={installing}
        onClick={async () => {
          setInstalling(true);
          if (!(await restartToUpdate(update.version))) setInstalling(false);
        }}
      >
        {installing ? <Spinner /> : <RotateCw />}
        Restart to update
      </Button>
    );
  }

  if (update.status === "downloading") {
    const pct = update.total ? Math.round((update.received / update.total) * 100) : null;
    return (
      <Button variant="outline" size="sm" disabled>
        <Spinner />
        {pct !== null ? `Downloading ${pct}%` : "Downloading…"}
      </Button>
    );
  }

  return (
    <Button
      variant="outline"
      size="sm"
      disabled={checking}
      onClick={async () => {
        setChecking(true);
        try {
          const st = await desktop?.updates?.check();
          if (st) setUpdate(st);
          if (st?.status === "current") toast("Rig is up to date.");
          else if (st?.status === "error") toast.error(st.message);
          else if (st?.status === "downloading") toast(`Rig ${st.version} is downloading…`);
          else if (st?.status === "ready") toast(`Rig ${st.version} is ready to install.`);
        } finally {
          setChecking(false);
        }
      }}
    >
      {checking ? <Spinner /> : <RotateCw />}
      {checking ? "Checking…" : "Check for updates"}
    </Button>
  );
}
