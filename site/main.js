// Rig — Authentic App Choreography & Deterministic Physics Engine
// 100% CSP-safe ('self' only: zero inline attributes, deterministic playhead + spring solvers).

// Rig on the web lives at app.rig.jeetstack.com. Rig 1.4.0 made browser pairing links on this
// address (https://rig.jeetstack.com/#pair=...); send those on with the fragment intact.
if (location.hash.startsWith("#pair=")) {
  location.replace(`https://app.rig.jeetstack.com/${location.hash}`);
}

const REPO = "github-bishwajeet/rigcode";
const LATEST = `https://github.com/${REPO}/releases/latest/download`;

// ============================================================================
// 1. Theme Switcher & OS Download Detection
// ============================================================================
const root = document.documentElement;
const urlParams = new URLSearchParams(window.location.search);
const urlTheme = urlParams.get("theme");
const savedTheme = (() => {
  if (urlTheme === "light" || urlTheme === "dark") return urlTheme;
  try {
    return localStorage.getItem("rig-site-theme");
  } catch {
    return null;
  }
})();
if (savedTheme === "light" || savedTheme === "dark") {
  root.dataset.theme = savedTheme;
}

document.getElementById("theme-toggle")?.addEventListener("click", () => {
  const darkNow =
    root.dataset.theme === "dark" ||
    (!root.dataset.theme && window.matchMedia("(prefers-color-scheme: dark)").matches);
  const next = darkNow ? "light" : "dark";
  root.dataset.theme = next;
  try {
    localStorage.setItem("rig-site-theme", next);
  } catch {
    // Ignore storage blocks.
  }
});

const platform = (() => {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/windows/i.test(ua)) return "windows";
  return "mac";
})();

const primaryBtn = document.getElementById("primary-download");
if (primaryBtn) {
  const label = primaryBtn.querySelector("span");
  if (platform === "windows") {
    primaryBtn.href = `${LATEST}/Rig-windows-x64.zip`;
    if (label) label.textContent = "Download for Windows";
  } else if (platform === "android") {
    primaryBtn.href = `${LATEST}/Rig-android.apk`;
    if (label) label.textContent = "Download for Android";
  } else if (platform === "ios") {
    primaryBtn.href = `https://github.com/${REPO}`;
    if (label) label.textContent = "Rig runs on Mac and Windows";
  }
}

fetch(`https://api.github.com/repos/${REPO}/releases/latest`)
  .then((r) => (r.ok ? r.json() : null))
  .then((release) => {
    const tag = release?.tag_name;
    const el = document.getElementById("version");
    if (tag && el) el.textContent = `Version ${tag.replace(/^v/, "")}`;
  })
  .catch(() => {});

for (const b of document.querySelectorAll("[data-copy]")) {
  b.addEventListener("click", async () => {
    const orig = b.textContent;
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Copied ✓";
      setTimeout(() => {
        b.textContent = orig;
      }, 1500);
    } catch {
      // Text stays selectable.
    }
  });
}

// ============================================================================
// 2. Physics & Bezier Trajectory Primitives
// ============================================================================
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function easeInOutCubic(t) {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - (-2 * x + 2) ** 3 / 2;
}

function stepSpring(state, dt, stiffness = 130, damping = 17) {
  const force = (state.target - state.pos) * stiffness;
  state.vel = (state.vel + force * dt) * Math.exp(-damping * dt);
  state.pos += state.vel * dt;
}

function curvedPoint(p0, p1, u, lift = -0.045) {
  const inv = 1 - u;
  const cx = (p0.x + p1.x) * 0.5 + (p1.y - p0.y) * 0.14;
  const cy = (p0.y + p1.y) * 0.5 + lift;
  return {
    x: inv * inv * p0.x + 2 * inv * u * cx + u * u * p1.x,
    y: inv * inv * p0.y + 2 * inv * u * cy + u * u * p1.y,
  };
}

function sampleTrack(waypoints, t) {
  if (t <= waypoints[0].t) return waypoints[0].pt();
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    if (t <= b.t) {
      const pa = a.pt();
      const pb = b.pt();
      const dur = Math.max(0.001, b.t - a.t);
      const u = easeInOutCubic((t - a.t) / dur);
      return curvedPoint(pa, pb, u, b.lift ?? -0.04);
    }
  }
  return waypoints[waypoints.length - 1].pt();
}

// ============================================================================
// 3. HERO STAGE: a film of the real Rig window, about two minutes long
//    1. Slack, Linear, Jira and the model picker  2. Ask first, Changes, the terminal
//    3. The cloud computer  4. Review, commit, ship and GitHub  5. Every page of the app
//    You does the clicking; up to four agents work at once, each on a task it's good at,
//    and the next one starts when one finishes. Times are seconds from the scene's start.
// ============================================================================
const SCENES = [
  ["intro", 1.0],
  ["slack", 6.4],
  ["linear", 6.6],
  ["jira", 6.0],
  ["model", 4.4],
  ["send", 3.2],
  ["work", 1.6],
  ["ask", 3.6],
  ["diff", 4.6],
  ["reply", 3.2],
  ["term", 6.6],
  ["cloud", 9.6],
  ["review", 4.4],
  ["commit", 3.2],
  ["palette", 4.6],
  ["ship", 4.6],
  ["github", 7.0],
  ["agents", 5.4],
  ["skills", 5.0],
  ["sync", 4.8],
  ["usage", 4.8],
  ["models", 4.8],
  ["activity", 5.2],
  ["cleanup", 5.0],
  ["news", 4.8],
  ["settings", 9.5],
  ["home", 1.6],
];
const B = {};
let FILM_DURATION = 0;
for (const [name, length] of SCENES) {
  B[name] = FILM_DURATION;
  FILM_DURATION += length;
}
const CHAPTER_STARTS = [0, B.work, B.cloud, B.review, B.agents, FILM_DURATION];
const CAPTIONS = [
  "Pick up a Slack thread, a Linear issue and a Jira ticket from the rail beside the chat, choose the agent and model, and send it all in one message.",
  "Ask first: you approve the edit, the diff lands in Changes, the test runs in the terminal, and other agents keep working in their own threads.",
  "Closing the lid? Move every thread to a free GitHub Codespace and keep going from your phone or the web.",
  "Review each file, commit, ship the pull request from the command palette, and check it in GitHub without leaving Rig.",
  "Everything else: agents, skills, sync, usage, local models, activity, clean up, news and settings.",
];

const $ = (id) => document.getElementById(id);
const stage = $("view-film");
const scaler = $("ra-scaler");
const rigWindow = $("rig-window");
const filmCaption = $("film-caption");

// The window is laid out at 1440 x 880 and scaled to the stage. On a phone it becomes Rig's
// narrow layout instead (720 wide: the thread, with Changes taking over when it matters), so
// the text stays readable.
let narrow = false;
if (stage && scaler && "ResizeObserver" in window) {
  new ResizeObserver(() => {
    narrow = stage.clientWidth < 700;
    cls(stage, "is-narrow", narrow);
    scaler.style.setProperty("--ra-scale", String(stage.clientWidth / (narrow ? 720 : 1440)));
  }).observe(stage);
}

const el = {
  slackIco: $("target-slack-ico"),
  linearIco: $("target-linear-ico"),
  jiraIco: $("target-jira-ico"),
  ghIco: $("target-gh-ico"),
  ovSlack: $("ov-slack"),
  slack: $("modal-slack"),
  slackMsg: $("slack-msg"),
  slackAdd: $("target-slack-send"),
  slackTip: $("slack-tip"),
  modelBtn: $("target-model-btn"),
  modelLabel: $("model-label"),
  picker: $("modal-model"),
  pkOpus: $("pk-opus"),
  pkOpusCheck: $("pk-opus-check"),
  pkSonnetCheck: $("pk-sonnet-check"),
  termBtn: $("target-term-btn"),
  term: $("ra-term"),
  termCmd: $("term-cmd"),
  termLines: document.querySelectorAll("#ra-term [data-term]"),
  claimDiff: $("claim-diff"),
  reply0: $("reply-0"),
  commitBox: $("commit-msg"),
  commitHint: $("commit-hint"),
  cloudNote: $("cloud-note"),
  cloudNoteTxt: $("cloud-note-txt"),
  toolsCloud: $("tools-cloud"),
  footEnv: $("foot-env"),
  chEnv: $("ch-env"),
  termCwd: $("term-cwd"),
  sbComp: $("sb-comp"),
  sbCompName: $("sb-comp-name"),
  sbCompNote: $("sb-comp-note"),
  sbSearch: $("sb-search"),
  slMentions: $("sl-mentions"),
  nav: {
    agents: $("nav-agents"),
    skills: $("nav-skills"),
    sync: $("nav-sync"),
    usage: $("nav-usage"),
    models: $("nav-models"),
    activity: $("nav-activity"),
    cleanup: $("nav-cleanup"),
    news: $("nav-news"),
    settings: $("nav-settings"),
  },
  proj: { payments: $("proj-payments"), auth: $("proj-auth"), infra: $("proj-infra") },
  ovLinear: $("ov-linear"),
  linear: $("modal-linear"),
  linIssue: $("lin-issue"),
  linStatus: $("lin-status-pill"),
  linStatusTxt: $("lin-status-txt"),
  linWork: $("target-linear-work"),
  tabTodo: $("tab-todo-n"),
  tabProg: $("tab-prog-n"),
  composer: $("ra-composer"),
  quote: $("comp-quote"),
  typed: $("comp-typed"),
  send: $("comp-send"),
  user1: $("user-1"),
  tools1: $("tools-1"),
  tools1Label: $("tools-1-label"),
  approval: $("approval-card"),
  allow: $("target-allow-btn"),
  receipt: $("approval-receipt"),
  reply: $("agent-reply-block"),
  streamParts: document.querySelectorAll("#agent-reply-block [data-stream]"),
  branchBtn: $("target-branch-btn"),
  envBtn: $("target-cloud-btn"),
  envLabel: $("env-label"),
  envMenu: $("modal-cloud"),
  envMac: $("env-mac"),
  envCloud: $("target-cloud-switch"),
  envMacCheck: $("env-mac-check"),
  envCloudCheck: $("env-cloud-check"),
  macState: $("mac-env-state"),
  cloudState: $("cloud-env-state"),
  saveTokens: $("target-save-tokens"),
  toast: $("ra-toast"),
  toastTxt: $("ra-toast-txt"),
  badge: $("changes-badge-num"),
  ahead: $("ch-ahead"),
  mergeLbl: $("merge-status-lbl"),
  mergeBtn: $("target-merge-btn"),
  fileStripe: $("file-stripe"),
  diff: $("target-diff-pane"),
  fileClaim: $("file-claim"),
  fileTest: $("file-test"),
  fileSql: $("file-sql"),
  chEmpty: $("ch-empty"),
  commit: $("target-commit-btn"),
  commitLbl: $("commit-lbl"),
  shipRow: $("ship-row"),
  ship: $("target-ship-pr-btn"),
  pr: $("pr-row"),
  prChecks: $("pr-checks"),
  footPr: $("foot-pr"),
  railActive: $("rail-active"),
  stream: document.querySelector(".ra-stream"),
  col: document.querySelector(".ra-col"),
  rows: {
    claude: $("th-row-claude"),
    codex: $("th-row-codex"),
    gemini: $("th-row-gemini"),
    cursor: $("th-row-cursor"),
    agy: $("th-row-agy"),
    kiro: $("th-row-kiro"),
    local: $("th-row-local"),
  },
  metaClaude: $("meta-claude"),
  metaCodex: $("meta-codex"),
  metaGemini: $("meta-gemini"),
  metaAgy: $("meta-agy"),
  metaKiro: $("meta-kiro"),
};

const DIFF_LINES = [
  [$("ud-ln-1"), "+  const claimed = await claimEvent(tx, evt.id);"],
  [$("ud-ln-2"), "+  if (!claimed) return { status: 200, deduped: true };"],
  [$("ud-ln-3"), "+  await chargeInvoice(tx, evt.data.object);"],
  [$("ud-ln-4"), "+  await markCharged(tx, evt.id);"],
];

const PREFILL = "Work on PAY-842: Duplicate Stripe charges when webhook retries overlap.";
const TYPED = " Add a replay test.";
const TERM_CMD = "bun test test/webhook-race.test.ts";

// Toggle a class only when it changes, so CSS animations aren't restarted every frame.
function cls(node, name, on) {
  if (node && node.classList.contains(name) !== on) node.classList.toggle(name, on);
}
function txt(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
}
// Play a one-shot entrance (is-new / is-bump) when something first appears.
const seen = new WeakMap();
function entrance(node, shown, name = "is-new") {
  if (!node) return;
  const was = seen.get(node) ?? false;
  if (shown && !was) {
    node.classList.remove(name);
    void node.offsetWidth;
    node.classList.add(name);
  }
  if (!shown) node.classList.remove(name);
  seen.set(node, shown);
}
const within = (t, a, b) => t >= a && t < b;

function ptOf(node, ox = 0.5, oy = 0.5, fbX = 0.5, fbY = 0.5) {
  if (!rigWindow || !node) return { x: fbX, y: fbY };
  const wr = rigWindow.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  if (wr.width < 20 || wr.height < 20 || r.width < 2) return { x: fbX, y: fbY };
  return {
    x: clamp((r.left - wr.left + r.width * ox) / wr.width, 0.02, 0.96),
    y: clamp((r.top - wr.top + r.height * oy) / wr.height, 0.04, 0.95),
  };
}
const at = (node, ox, oy, fx, fy) => () => ptOf(node, ox, oy, fx, fy);
const fixed = (x, y) => () => ({ x, y });

// ---- You: where your cursor goes, what it clicks and what it says ----
// go(): arrive at `t`, stay until `until` (drifting `dx` across the element), then move on.
const YOU = [{ t: 0, pt: fixed(0.5, 0.62) }];
const CLICKS = [];
const CHAT_WINDOWS = [];
function go(t, until, node, ox = 0.5, oy = 0.5, fb = [0.5, 0.5], dx = 0) {
  const lift = YOU.length % 4 < 2 ? -0.03 : 0.03;
  YOU.push({ t, pt: at(node, ox, oy, fb[0], fb[1]), lift });
  YOU.push({ t: until, pt: at(node, ox + dx, oy, fb[0], fb[1]), lift: 0 });
}
function rest(t, until, x, y) {
  YOU.push({ t, pt: fixed(x, y), lift: 0.03 });
  YOU.push({ t: until, pt: fixed(x + 0.035, y + 0.012), lift: 0 });
}
function tap(t, node) {
  if (node) CLICKS.push({ key: "you", at: t, target: () => node });
}
// Toasts (sonner): what a click led to
const TOASTS = [];
function toastAt(s, e, text) {
  TOASTS.push({ s, e, text });
}
function say(s, e, text, key = "you") {
  CHAT_WINDOWS.push({ key, s, e, text });
}

// State changes that are just a class on for a while (hover, open, checked, …).
const FX = [];
function fx(node, name, s, e = FILM_DURATION + 1) {
  if (node) FX.push({ node, name, s, e });
}
const hot = (node, s, e) => fx(node, "is-hot", s, e);
const q = (id) => $(id);
// A page stays up from its sidebar click until the next page (or the thread) opens.
const PAGES = [
  "agents",
  "skills",
  "sync",
  "usage",
  "models",
  "activity",
  "cleanup",
  "news",
  "settings",
];
const pageEnd = (name) => {
  const next = PAGES[PAGES.indexOf(name) + 1];
  return next ? B[next] + 0.7 : B.home + 0.95;
};

// 1. Slack: add maya's message to the composer
{
  const s = B.slack;
  go(s + 0.6, s + 0.9, el.slackIco, 0.5, 0.5, [0.71, 0.47]);
  tap(s + 0.7, el.slackIco);
  go(s + 2.0, s + 2.8, el.slackMsg, 0.55, 0.55, [0.55, 0.46], 0.08);
  go(s + 3.6, s + 4.6, el.slackAdd, 0.5, 0.55, [0.78, 0.35]);
  tap(s + 4.0, el.slackAdd);
  say(s + 4.1, s + 5.4, "Added to my message");
}
// Linear: move PAY-842 to In progress, then Work on it
{
  const s = B.linear;
  go(s + 0.5, s + 0.8, el.linearIco, 0.5, 0.5, [0.71, 0.53]);
  tap(s + 0.6, el.linearIco);
  go(s + 2.4, s + 3.2, el.linStatus, 0.4, 0.55, [0.62, 0.42]);
  tap(s + 2.8, el.linStatus);
  say(s + 3.0, s + 4.2, "PAY-842 → In progress");
  go(s + 4.6, s + 5.6, el.linWork, 0.5, 0.55, [0.68, 0.42]);
  tap(s + 5.4, el.linWork);
}
// Jira: the support team's ticket moves to In Progress too
{
  const s = B.jira;
  go(s + 0.6, s + 0.9, el.jiraIco, 0.5, 0.5, [0.71, 0.59]);
  tap(s + 0.7, el.jiraIco);
  go(s + 1.9, s + 2.6, q("jira-status-pill"), 0.4, 0.55, [0.62, 0.42]);
  tap(s + 2.4, q("jira-status-pill"));
  go(s + 3.1, s + 3.8, q("jira-opt-prog"), 0.35, 0.5, [0.62, 0.47]);
  tap(s + 3.5, q("jira-opt-prog"));
  say(s + 3.7, s + 4.9, "AUTH-212 → In Progress");
  rest(s + 4.8, s + 5.5, 0.6, 0.6);
}
// Pick the model for this message
{
  const s = B.model;
  go(s + 0.6, s + 0.9, el.modelBtn, 0.55, 0.55, [0.6, 0.9]);
  tap(s + 0.7, el.modelBtn);
  go(s + 2.2, s + 3.0, el.pkOpus, 0.3, 0.5, [0.58, 0.8]);
  tap(s + 2.8, el.pkOpus);
  say(s + 3.0, s + 4.2, "Opus for this one");
}
// Finish the message and send it
{
  const s = B.send;
  go(s + 1.9, s + 2.6, el.send, 0.5, 0.5, [0.69, 0.86]);
  tap(s + 2.3, el.send);
}
// 2. Ask first: allow the edit, watch the diff, run the test
go(B.ask + 1.6, B.ask + 2.6, el.allow, 0.5, 0.55, [0.26, 0.6]);
tap(B.ask + 2.2, el.allow);
rest(B.diff + 1.0, B.diff + 3.8, 0.62, 0.42);
{
  const s = B.term;
  go(s + 0.6, s + 1.0, el.termBtn, 0.5, 0.55, [0.5, 0.95]);
  tap(s + 0.8, el.termBtn);
  rest(s + 2.0, s + 4.4, 0.42, 0.66);
  say(s + 4.5, s + 5.6, "1 charge out of 20");
  go(s + 5.6, s + 6.2, el.termBtn, 0.5, 0.55, [0.5, 0.95]);
  tap(s + 5.9, el.termBtn);
}
// 3. Move to the cloud computer
{
  const s = B.cloud;
  go(s + 0.7, s + 1.1, el.envBtn, 0.5, 0.55, [0.63, 0.04]);
  tap(s + 0.9, el.envBtn);
  go(s + 2.2, s + 3.3, el.envCloud, 0.35, 0.5, [0.6, 0.16]);
  tap(s + 3.0, el.envCloud);
  say(s + 4.0, s + 5.8, "Mac can sleep now");
  rest(s + 5.0, s + 8.6, 0.56, 0.5);
}
// 4. Review the second file, commit, ship from the command palette, check GitHub
{
  const s = B.review;
  go(s + 0.9, s + 1.4, el.fileClaim, 0.4, 0.5, [0.84, 0.26]);
  tap(s + 1.2, el.fileClaim);
  go(s + 2.2, s + 3.8, el.claimDiff, 0.3, 0.6, [0.84, 0.36], 0.25);
}
go(B.commit + 0.7, B.commit + 1.3, el.commit, 0.42, 0.55, [0.86, 0.91]);
tap(B.commit + 1.0, el.commit);
{
  const s = B.palette;
  rest(s + 0.1, s + 1.4, 0.55, 0.52);
  say(s + 0.1, s + 1.0, "⌘⇧P");
  go(s + 2.2, s + 3.6, q("palette-row-ship"), 0.3, 0.5, [0.5, 0.4]);
  tap(s + 3.4, q("palette-row-ship"));
}
{
  const s = B.ship;
  go(s + 1.0, s + 1.7, q("ship-body"), 0.35, 0.4, [0.5, 0.5], 0.15);
  go(s + 2.2, s + 3.0, q("ship-confirm"), 0.5, 0.5, [0.6, 0.62]);
  tap(s + 2.7, q("ship-confirm"));
}
{
  const s = B.github;
  go(s + 0.8, s + 1.1, el.ghIco, 0.5, 0.5, [0.71, 0.41]);
  tap(s + 0.9, el.ghIco);
  go(s + 1.8, s + 2.6, q("github-row-419"), 0.35, 0.35, [0.5, 0.4], 0.1);
  say(s + 2.0, s + 2.9, "Checks pass");
  go(s + 2.9, s + 3.2, q("github-merge-419"), 0.5, 0.5, [0.6, 0.4]);
  tap(s + 3.05, q("github-merge-419"));
  go(s + 3.7, s + 4.4, q("github-merge-go"), 0.5, 0.5, [0.6, 0.5]);
  tap(s + 4.2, q("github-merge-go"));
  toastAt(s + 4.35, s + 5.9, "Merged #419 into main");
  go(s + 4.8, s + 5.1, q("github-tab-review"), 0.5, 0.5, [0.55, 0.25]);
  tap(s + 4.95, q("github-tab-review"));
  go(s + 5.6, s + 6.5, q("github-ai-review"), 0.5, 0.5, [0.6, 0.35]);
  tap(s + 6.1, q("github-ai-review"));
  toastAt(s + 6.25, s + 7.8, "AI review started on #418");
}
// 5. Every page of the app, from the sidebar
const NAV_Y = {
  agents: 0.53,
  skills: 0.565,
  sync: 0.6,
  usage: 0.63,
  models: 0.665,
  activity: 0.7,
  cleanup: 0.73,
  news: 0.765,
  settings: 0.8,
};
for (const name of PAGES) {
  const s = B[name];
  go(s + 0.4, s + 0.7, el.nav[name], 0.3, 0.5, [0.06, NAV_Y[name]]);
  tap(s + 0.55, el.nav[name]);
  hot(el.nav[name], s + 0.3, s + 0.7);
  fx(el.nav[name], "is-active", s + 0.7, pageEnd(name));
  fx(q(`view-${name}`), "is-shown", s + 0.7, pageEnd(name));
}
{
  const s = B.agents;
  const e = pageEnd("agents");
  go(s + 2.3, s + 2.9, q("agents-install-grok"));
  hot(q("agents-install-grok"), s + 2.1, s + 2.8);
  tap(s + 2.6, q("agents-install-grok"));
  fx(q("agents-install-grok"), "is-installing", s + 2.7, e);
  go(s + 3.6, s + 4.0, q("agents-manage-claude"));
  tap(s + 3.8, q("agents-manage-claude"));
  fx(q("agents-manage-claude"), "is-open", s + 3.95, s + 4.95);
  fx(q("agents-menu-claude"), "is-visible", s + 3.95, s + 4.95);
  go(s + 4.4, s + 5.0, q("agents-menu-signin"), 0.3);
  hot(q("agents-menu-signin"), s + 4.3, s + 4.95);
  tap(s + 4.8, q("agents-menu-signin"));
  toastAt(s + 5.0, e + 0.8, "Signed in to Claude Code again");
}
{
  const s = B.skills;
  const e = pageEnd("skills");
  const sw = q("skills-switch-webapp-testing");
  go(s + 1.2, s + 1.6, q("skills-row-webapp-testing"), 0.4);
  hot(q("skills-row-webapp-testing"), s + 1.1, s + 2.4);
  go(s + 1.8, s + 2.3, sw);
  tap(s + 2.0, sw);
  fx(sw?.parentElement, "is-busy", s + 2.0, s + 2.4);
  fx(sw, "is-on", s + 2.15, e);
  go(s + 3.0, s + 3.4, q("skills-scope"));
  tap(s + 3.2, q("skills-scope"));
  fx(q("skills-scope"), "is-open", s + 3.35, s + 4.55);
  fx(q("skills-scope-menu"), "is-visible", s + 3.35, s + 4.55);
  go(s + 3.9, s + 4.6, q("skills-scope-payments"), 0.3);
  hot(q("skills-scope-payments"), s + 3.8, s + 4.55);
  tap(s + 4.4, q("skills-scope-payments"));
}
{
  const s = B.sync;
  const e = pageEnd("sync");
  go(s + 2.1, s + 2.5, q("sync-row-refunds"), 0.08);
  tap(s + 2.3, q("sync-row-refunds"));
  fx(q("sync-row-refunds"), "is-checked", s + 2.4, s + 4.35);
  go(s + 2.9, s + 3.3, q("sync-row-ledger"), 0.08);
  tap(s + 3.1, q("sync-row-ledger"));
  fx(q("sync-row-ledger"), "is-checked", s + 3.2, s + 4.35);
  go(s + 3.8, s + 4.5, q("sync-add"));
  hot(q("sync-add"), s + 3.7, s + 4.35);
  tap(s + 4.2, q("sync-add"));
  toastAt(s + 4.35, e + 0.6, "Added 2 threads to Rig");
}
{
  const s = B.usage;
  const e = pageEnd("usage");
  const bars = q("usage-bars")?.children ?? [];
  go(s + 1.2, s + 1.7, bars[28], 0.5, 0.3);
  hot(bars[28], s + 1.1, s + 1.8);
  go(s + 2.8, s + 3.2, q("usage-metric-tokens"));
  tap(s + 3.0, q("usage-metric-tokens"));
  fx(q("usage-metric-tokens"), "is-active", s + 3.1, e);
  fx(q("usage-metric-cost"), "is-active", 0, s + 3.1);
  fx(q("usage-metric-cost"), "is-active", e, FILM_DURATION + 1);
  go(s + 3.8, s + 4.5, bars[29], 0.5, 0.3);
  hot(bars[29], s + 3.7, e);
}
{
  const s = B.models;
  const e = pageEnd("models");
  go(s + 2.3, s + 2.9, q("models-install-coder7b"));
  hot(q("models-install-coder7b"), s + 2.2, s + 2.8);
  tap(s + 2.6, q("models-install-coder7b"));
  fx(q("models-row-coder7b"), "is-pulling", s + 2.7, e);
}
{
  const s = B.activity;
  const e = pageEnd("activity");
  go(s + 1.2, s + 1.7, q("activity-unload"));
  hot(q("activity-unload"), s + 1.1, s + 1.6);
  tap(s + 1.5, q("activity-unload"));
  fx(q("activity-sug-unload"), "is-done", s + 1.6, e);
  go(s + 2.4, s + 2.9, q("activity-sort-cpu"));
  tap(s + 2.7, q("activity-sort-cpu"));
  fx(q("activity-sort-cpu"), "is-active", s + 2.8, e);
  fx(q("activity-sort-memory"), "is-active", 0, s + 2.8);
  fx(q("activity-sort-memory"), "is-active", e, FILM_DURATION + 1);
  fx(q("activity-apps"), "is-cpu", s + 2.8, e);
  go(s + 3.4, s + 4.1, q("activity-app-docker"), 0.4);
  hot(q("activity-app-docker"), s + 3.3, e);
  go(s + 4.3, s + 5.0, q("activity-quit-docker"));
  hot(q("activity-quit-docker"), s + 4.2, s + 4.85);
  tap(s + 4.7, q("activity-quit-docker"));
  fx(q("activity-app-docker"), "is-quit", s + 4.85, e);
  fx(q("activity-sug-docker"), "is-done", s + 4.85, e);
  toastAt(s + 4.9, e + 0.5, "Quit Docker");
}
{
  const s = B.cleanup;
  const e = pageEnd("cleanup");
  go(s + 1.2, s + 1.6, q("cleanup-row-auth"), 0.5);
  hot(q("cleanup-row-auth"), s + 1.1, s + 1.7);
  go(s + 1.9, s + 2.3, q("cleanup-check-auth"));
  tap(s + 2.1, q("cleanup-check-auth"));
  fx(q("view-cleanup"), "is-more", s + 2.2, s + 4.0);
  go(s + 2.8, s + 3.3, q("cleanup-remove"));
  hot(q("cleanup-remove"), s + 2.7, s + 3.2);
  tap(s + 3.1, q("cleanup-remove"));
  toastAt(s + 3.2, s + 4.8, "Moved 25.1 GB to the Trash");
  go(s + 3.7, s + 4.0, q("cleanup-tab-files"));
  hot(q("cleanup-tab-files"), s + 3.6, s + 4.0);
  tap(s + 3.85, q("cleanup-tab-files"));
  fx(q("view-cleanup"), "is-files", s + 4.0, e);
}
{
  const s = B.news;
  const e = pageEnd("news");
  go(s + 2.0, s + 2.4, q("news-card-github"), 0.4, 0.3);
  hot(q("news-card-github"), s + 1.9, e);
  tap(s + 2.3, q("news-card-github"));
  fx(q("news-card-github"), "is-open", s + 2.4, e);
  go(s + 3.0, s + 4.5, q("news-card-github"), 0.3, 0.6, [0.5, 0.5], 0.3);
}
{
  const s = B.settings;
  const e = pageEnd("settings");
  const tab = (name, from, to) => {
    fx(q(`settings-tab-${name}`), "is-active", from, to);
    fx(q(`settings-pane-${name}`), "is-shown", from, to);
  };
  tab("integrations", 0, s + 3.35);
  tab("integrations", e, FILM_DURATION + 1);
  go(s + 1.4, s + 2.0, q("settings-jira-connect"));
  hot(q("settings-jira-connect"), s + 1.3, s + 1.9);
  tap(s + 1.8, q("settings-jira-connect"));
  fx(q("settings-jira"), "is-open", s + 1.95, e);
  go(s + 3.0, s + 3.5, q("settings-tab-cloud"));
  hot(q("settings-tab-cloud"), s + 2.9, s + 3.35);
  tap(s + 3.35, q("settings-tab-cloud"));
  tab("cloud", s + 3.35, s + 6.15);
  go(s + 4.3, s + 4.9, q("settings-cloud-bring"));
  hot(q("settings-cloud-bring"), s + 4.2, s + 4.8);
  tap(s + 4.7, q("settings-cloud-bring"));
  fx(q("settings-cloud-work"), "is-done", s + 4.8, e);
  go(s + 5.8, s + 6.3, q("settings-tab-secrets"));
  tap(s + 6.15, q("settings-tab-secrets"));
  tab("secrets", s + 6.15, s + 8.25);
  go(s + 6.9, s + 7.4, q("settings-secret-reveal"));
  hot(q("settings-secret-reveal"), s + 6.8, s + 7.4);
  tap(s + 7.2, q("settings-secret-reveal"));
  fx(q("settings-secret-webhook"), "is-revealed", s + 7.3, e);
  go(s + 7.9, s + 8.4, q("settings-tab-mobile"));
  tap(s + 8.25, q("settings-tab-mobile"));
  tab("mobile", s + 8.25, e);
  go(s + 8.8, s + 9.3, q("settings-awake-switch"));
  tap(s + 9.1, q("settings-awake-switch"));
  fx(q("settings-awake-switch"), "is-on", s + 9.2, e);
}
// Back to the thread
go(B.home + 0.6, B.home + 1.0, el.rows.claude, 0.5, 0.5, [0.1, 0.16]);
tap(B.home + 0.8, el.rows.claude);
YOU.push({ t: FILM_DURATION, pt: fixed(0.5, 0.62), lift: -0.03 });
// The pages add their sidebar clicks first; play every stop in time order.
YOU.sort((a, b) => a.t - b.t);

// Dialogs, menus and their hovers (the thread scenes)
{
  const s = B.slack;
  for (const n of [el.ovSlack, el.slack]) fx(n, "is-visible", s + 0.85, s + 6.0);
  fx(el.slackIco, "is-active-int", s + 0.85, s + 6.0);
  hot(el.slackMsg, s + 1.8, s + 6.0);
  hot(el.slackAdd, s + 3.3, s + 4.0);
  fx(el.slackAdd, "is-done", s + 4.0);
  fx(el.slackTip, "is-visible", s + 3.8, s + 5.0);
}
{
  const s = B.linear;
  for (const n of [el.ovLinear, el.linear]) fx(n, "is-visible", s + 0.75, s + 5.6);
  fx(el.linearIco, "is-active-int", s + 0.75, s + 5.6);
  hot(el.linIssue, s + 1.4, s + 5.6);
  hot(el.linWork, s + 4.4, s + 5.6);
}
{
  const s = B.jira;
  for (const n of [q("ov-jira"), q("modal-jira")]) fx(n, "is-visible", s + 0.85, s + 5.6);
  fx(el.jiraIco, "is-active-int", s + 0.85, s + 5.6);
  hot(q("jira-issue"), s + 1.4, s + 5.6);
  hot(q("jira-status-pill"), s + 1.8, s + 2.5);
  fx(q("jira-status-menu"), "is-visible", s + 2.5, s + 3.6);
  hot(q("jira-opt-prog"), s + 3.0, s + 3.6);
}
{
  const s = B.model;
  fx(el.modelBtn, "is-open", s + 0.85, s + 3.4);
  fx(el.picker, "is-visible", s + 0.85, s + 3.4);
  hot(el.pkOpus, s + 1.9, s + 3.4);
}
fx(el.termBtn, "is-open", B.term + 0.95, B.term + 6.05);
fx(el.term, "is-open", B.term + 0.95, B.term + 6.05);
{
  const s = B.cloud;
  fx(el.envBtn, "is-open", s + 1.05, s + 3.4);
  fx(el.envMenu, "is-visible", s + 1.05, s + 3.4);
  hot(el.envCloud, s + 1.9, s + 3.4);
}
hot(el.fileClaim, B.review + 0.6, B.review + 1.5);
{
  const s = B.palette;
  for (const n of [q("palette-overlay"), q("modal-palette")]) fx(n, "is-visible", s + 0.5, s + 3.8);
  hot(q("palette-row-focus-mode"), s + 0.5, s + 1.0);
  hot(q("palette-row-ship"), s + 1.0, s + 3.8);
}
{
  const s = B.ship;
  for (const n of [q("ov-ship"), q("modal-ship")]) fx(n, "is-visible", s, s + 3.4);
  fx(q("ship-body"), "is-focused", s + 0.9, s + 1.9);
  hot(q("ship-confirm"), s + 2.0, s + 2.8);
  fx(q("ship-confirm"), "is-busy", s + 2.8, s + 3.4);
}
{
  const s = B.github;
  for (const n of [q("ov-github"), q("modal-github")]) fx(n, "is-visible", s + 1.05, s + 6.7);
  fx(el.ghIco, "is-active-int", s + 0.9, s + 6.7);
  hot(q("github-row-419"), s + 1.6, s + 4.35);
  hot(q("github-merge-419"), s + 2.8, s + 3.15);
  fx(q("github-row-419"), "is-open", s + 3.15, s + 4.35);
  hot(q("github-merge-go"), s + 3.6, s + 4.35);
  fx(q("github-row-419"), "is-merged", s + 4.35, FILM_DURATION + 1);
  hot(q("github-tab-review"), s + 4.7, s + 5.05);
  fx(q("modal-github"), "is-review", s + 5.05, s + 7.0);
  hot(q("github-rv-418"), s + 5.4, s + 6.7);
  hot(q("github-ai-review"), s + 5.6, s + 6.7);
}
toastAt(B.jira + 3.7, B.jira + 5.6, "AUTH-212 moved to In Progress");
toastAt(B.cloud + 3.8, B.cloud + 6.8, "Moved 7 threads to rig-cloud. Your Mac can sleep.");
toastAt(B.ship + 3.6, B.github + 2.4, "Opened pull request #419");
toastAt(B.settings + 4.9, B.settings + 6.2, "The cloud's changes are in your files");
TOASTS.sort((a, b) => a.s - b.s);
// Skills: the scope picked in the menu
const skillsScopeLabel = q("skills-scope")?.querySelector("span");

// The thread row is selected whenever no page is open
fx(el.rows.claude, "is-selected", 0, B.agents + 0.7);
fx(el.rows.claude, "is-selected", B.home + 0.95, FILM_DURATION + 1);

// ---- Agents: four at a time, each task one they're good at ----
// A task is a few stops: where the agent goes, how long it works there and what its pill says.
// Its cursor fades in when the task starts and out when it's done, and its sidebar thread
// shows it running meanwhile. Lane 0 is the one shown on a phone.
const AGENT_ROW = {
  claude: "claude",
  codex: "codex",
  gemini: "gemini",
  agy: "agy",
  cursor: "cursor",
  opencode: "local",
  kiro: "kiro",
};
const row = (who) => el.rows[AGENT_ROW[who]];
const R = (who, t, f, say, x = 0.5) => ({ t, for: f, on: row(who), say, x });
const AGENT_TASKS = [
  // Lane 0: the Stripe fix and other hands-on work
  {
    who: "claude",
    lane: 0,
    steps: [
      R("claude", 0.2, 2.2, "Starting: Stripe double charges"),
      {
        t: B.slack + 2.3,
        for: 3.2,
        on: el.slackMsg,
        say: "Reading maya's report",
        x: 0.25,
        y: 0.6,
      },
      { t: B.linear + 0.9, for: 3.6, on: el.linIssue, say: "14 duplicate rows. Ouch", x: 0.3 },
      {
        t: 12.8,
        for: 2.4,
        on: el.typed?.parentElement,
        say: "Planning the fix",
        x: 0.15,
        ring: false,
      },
    ],
  },
  {
    who: "cursor",
    lane: 0,
    steps: [
      R("cursor", 16.4, 2.4, "Starting: rotate the SAML key"),
      { t: 19.7, for: 2.6, on: el.proj.auth, say: "Finding the old cert", x: 0.3 },
      R("cursor", 23.2, 2.4, "Pulled auth-gateway main", 0.3),
      R("cursor", 26.5, 1.3, "Done: new cert until 2027"),
    ],
  },
  {
    who: "claude",
    lane: 0,
    steps: [
      {
        t: B.work + 0.9,
        for: 2.6,
        on: el.approval,
        say: "Asking before I edit",
        x: 0.7,
        y: 0.25,
        ring: false,
      },
      {
        t: B.diff - 0.6,
        for: 4.4,
        on: el.diff,
        say: "Claiming event_id first",
        x: 0.2,
        y: 0.55,
        dx: 0.4,
      },
      {
        t: B.reply + 0.2,
        for: 3.2,
        on: el.reply,
        say: "Writing the summary",
        x: 0.15,
        y: 0.3,
        dx: 0.5,
      },
      {
        t: B.term + 1.2,
        for: 3.8,
        on: el.term,
        say: "Watching my test run",
        x: 0.25,
        y: 0.55,
        ring: false,
      },
    ],
  },
  {
    who: "claude",
    lane: 0,
    steps: [
      { t: B.cloud + 3.5, for: 2.8, on: el.cloudNote, say: "Waking on rig-cloud", x: 0.2, dx: 0.4 },
      {
        t: B.cloud + 7.2,
        for: 2.6,
        on: el.toolsCloud,
        say: "Tests pass there too",
        x: 0.1,
        dx: 0.45,
      },
      {
        t: B.review + 1.1,
        for: 3.4,
        on: el.commitBox,
        say: "Writing the commit message",
        x: 0.15,
        dx: 0.55,
      },
    ],
  },
  {
    who: "gemini",
    lane: 0,
    steps: [
      R("gemini", B.commit + 1.6, 2.4, "Starting: review #418"),
      R("gemini", B.palette + 1.7, 2.6, "Using the review skill", 0.3),
      R("gemini", B.ship + 0.6, 2.6, "PKCE verifier uses S256"),
      { t: B.ship + 4.1, for: 2.6, on: el.proj.auth, say: "Approved #418", x: 0.3 },
    ],
  },
  {
    who: "codex",
    lane: 0,
    steps: [
      R("codex", B.github + 3.4, 2.6, "Starting: index for refunds"),
      { t: B.agents + 1.0, for: 2.8, on: q("agents-row-codex"), say: "Signed in, ready", x: 0.35 },
      R("codex", B.agents + 4.7, 2.6, "Index built in 3m 12s"),
    ],
  },
  {
    who: "opencode",
    lane: 0,
    steps: [
      R("opencode", B.skills + 3.2, 2.6, "Starting: OpenAPI spec"),
      R("opencode", B.sync + 1.7, 2.4, "Qwen3 8B, on this Mac", 0.3),
      R("opencode", B.usage + 0.2, 2.6, "14 endpoints documented"),
      {
        t: B.usage + 3.7,
        for: 3.0,
        on: el.proj.payments,
        say: "Reading payments-core routes",
        x: 0.3,
      },
      {
        t: B.models + 3.0,
        for: 2.4,
        on: q("models-row-coder7b"),
        say: "Coder 7B fits here too",
        x: 0.65,
      },
    ],
  },
  {
    who: "claude",
    lane: 0,
    steps: [
      {
        t: B.activity + 1.6,
        for: 3.0,
        on: q("activity-app-claude"),
        say: "That's me: 640 MB",
        x: 0.35,
      },
      R("claude", B.activity + 5.5, 2.6, "Writing 3 more replay tests"),
      R("claude", B.cleanup + 3.8, 2.6, "All 5 pass"),
    ],
  },
  {
    who: "kiro",
    lane: 0,
    steps: [
      R("kiro", B.news + 2.8, 2.6, "Starting: Terraform drift"),
      {
        t: B.settings + 1.5,
        for: 2.6,
        on: el.proj.infra,
        say: "Reading cloud-infra state",
        x: 0.3,
      },
      R("kiro", B.settings + 5.0, 2.6, "Drift: Redis node size"),
      R("kiro", B.settings + 8.5, 2.4, "Spec synced to GitHub", 0.3),
    ],
  },

  // Lane 1: databases, CI and reviews
  {
    who: "codex",
    lane: 1,
    steps: [
      R("codex", 0.6, 2.6, "Starting: Postgres index"),
      { t: 4.1, for: 2.6, on: el.mergeLbl, say: "Checking main for conflicts", x: 0.3 },
      R("codex", 7.6, 2.6, "CREATE INDEX CONCURRENTLY"),
      R("codex", 11.1, 2.6, "62% of my limit left", 0.3),
    ],
  },
  {
    who: "agy",
    lane: 1,
    steps: [
      R("agy", 15.0, 2.6, "Starting: Redis failover flake"),
      R("agy", 18.5, 2.6, "Pulling CI run #8812", 0.3),
      { t: 22.0, for: 2.6, on: el.proj.infra, say: "Reading the CI logs", x: 0.3 },
      R("agy", 25.5, 2.4, "Found it: DNS TTL is 30s"),
    ],
  },
  {
    who: "codex",
    lane: 1,
    steps: [
      R("codex", B.ask + 0.2, 2.4, "Starting: review the migration"),
      { t: B.ask + 3.5, for: 2.6, on: el.fileStripe, say: "No lock clash on ledger", x: 0.35 },
      { t: B.diff + 3.2, for: 3.0, on: el.fileSql, say: "0042 is backward-safe", x: 0.35 },
      R("codex", B.reply + 2.5, 2.6, "Done: migration approved"),
    ],
  },
  {
    who: "gemini",
    lane: 1,
    steps: [
      { t: B.term + 3.2, for: 2.6, on: el.fileTest, say: "This test covers the race", x: 0.35 },
      R("gemini", B.term + 6.7, 2.6, "Left 2 comments on #418"),
      { t: B.cloud + 3.6, for: 2.6, on: el.rows.codex, say: "Reading Codex's #420", x: 0.35 },
      R("gemini", B.cloud + 7.1, 2.4, "Review moved to rig-cloud"),
    ],
  },
  {
    who: "agy",
    lane: 1,
    steps: [
      R("agy", B.review + 1.2, 2.6, "Starting: failover fix"),
      {
        t: B.commit + 0.3,
        for: 2.6,
        on: el.cloudNote,
        say: "rig-cloud: 4 cores, 16 GB",
        x: 0.3,
        dx: 0.3,
      },
      R("agy", B.palette + 0.6, 2.6, "Failover 48/48 pass"),
      {
        t: B.palette + 4.1,
        for: 2.4,
        on: el.proj.infra,
        say: "Writing the failover runbook",
        x: 0.3,
      },
    ],
  },
  {
    who: "kiro",
    lane: 1,
    steps: [
      R("kiro", B.ship + 3.2, 2.6, "Starting: Terraform drift"),
      { t: B.github + 2.1, for: 2.6, on: el.proj.infra, say: "terraform plan: 2 drifts", x: 0.3 },
      { t: B.github + 5.6, for: 2.6, on: el.rows.agy, say: "Telling Antigravity", x: 0.3 },
      {
        t: B.agents + 2.1,
        for: 2.6,
        on: q("agents-row-kiro"),
        say: "Spec split into 4 tasks",
        x: 0.35,
      },
    ],
  },
  {
    who: "cursor",
    lane: 1,
    steps: [
      R("cursor", B.skills + 0.6, 2.6, "Starting: admin UI for keys"),
      { t: B.skills + 4.1, for: 2.6, on: el.proj.auth, say: "Editing KeysPage.tsx", x: 0.3 },
      R("cursor", B.sync + 2.6, 2.6, "UI tests: 112 pass"),
      { t: B.usage + 1.3, for: 2.4, on: el.proj.auth, say: "Two more SAML call sites", x: 0.3 },
    ],
  },
  {
    who: "gemini",
    lane: 1,
    steps: [
      R("gemini", B.models + 0.2, 2.6, "Starting: review #420"),
      { t: B.models + 3.7, for: 1.6, on: el.rows.codex, say: "Reading Codex's PR", x: 0.35 },
      {
        t: B.activity + 1.1,
        for: 2.6,
        on: q("activity-app-gemini"),
        say: "Gemini: 296 MB",
        x: 0.35,
      },
      R("gemini", B.activity + 4.6, 2.6, "Approved #420"),
    ],
  },
  {
    who: "codex",
    lane: 1,
    steps: [
      R("codex", B.cleanup + 3.3, 2.6, "Starting: refunds backfill"),
      { t: B.news + 1.8, for: 2.6, on: el.proj.payments, say: "Batching 50k rows", x: 0.3 },
      R("codex", B.settings + 0.5, 2.6, "Backfill 40% done"),
      {
        t: B.settings + 4.0,
        for: 2.6,
        on: el.proj.payments,
        say: "Verifying refund totals",
        x: 0.3,
      },
      R("codex", B.settings + 7.5, 2.6, "Backfill done"),
    ],
  },

  // Lane 2: infra, docs and the other projects
  {
    who: "kiro",
    lane: 2,
    steps: [
      R("kiro", 1.2, 2.6, "Starting: Terraform drift"),
      { t: 4.7, for: 2.6, on: el.proj.infra, say: "Reading cloud-infra state", x: 0.3 },
      { t: 8.2, for: 2.6, on: el.rows.agy, say: "Telling Antigravity", x: 0.3 },
      R("kiro", 11.7, 2.4, "Fix spec written"),
    ],
  },
  {
    who: "opencode",
    lane: 2,
    steps: [
      R("opencode", 15.4, 2.6, "Starting: OpenAPI spec"),
      R("opencode", 18.9, 2.6, "Qwen3 8B, on this Mac", 0.3),
      { t: 22.4, for: 2.6, on: el.proj.payments, say: "Reading payments-core routes", x: 0.3 },
      {
        t: 25.9,
        for: 2.6,
        on: el.reply0,
        say: "Documenting deduped: true",
        x: 0.55,
        y: 0.6,
        ring: false,
      },
    ],
  },
  {
    who: "cursor",
    lane: 2,
    steps: [
      R("cursor", B.ask + 1.8, 2.6, "Starting: a rotation test"),
      {
        t: B.diff + 2.1,
        for: 3.0,
        on: el.fileTest,
        say: "Borrowing this race test",
        x: 0.6,
        dx: 0.2,
      },
      R("cursor", B.reply + 1.4, 2.6, "Wrote a rotation test"),
      {
        t: B.term + 2.6,
        for: 3.0,
        on: el.term,
        say: "412ms, nice",
        x: 0.7,
        y: 0.85,
        dx: 0.15,
        ring: false,
      },
    ],
  },
  {
    who: "kiro",
    lane: 2,
    steps: [
      R("kiro", B.term + 6.0, 2.6, "Task 2 of 4"),
      { t: B.cloud + 2.9, for: 2.6, on: el.proj.infra, say: "Moving to rig-cloud", x: 0.3 },
      R("kiro", B.cloud + 6.4, 2.6, "terraform apply: done"),
    ],
  },
  {
    who: "cursor",
    lane: 2,
    steps: [
      R("cursor", B.review + 0.7, 1.6, "Starting: review claim-event.ts"),
      {
        t: B.review + 3.2,
        for: 2.2,
        on: el.claimDiff,
        say: "Nit: name the constant",
        x: 0.65,
        y: 0.3,
      },
      R("cursor", B.commit + 2.3, 2.6, "Opened PR #52"),
    ],
  },
  {
    who: "opencode",
    lane: 2,
    steps: [
      R("opencode", B.palette + 2.6, 2.6, "Starting: docs for #419"),
      { t: B.ship + 1.5, for: 2.6, on: el.proj.payments, say: "Adding 409 responses", x: 0.3 },
      R("opencode", B.github + 0.4, 2.6, "Spec validates"),
      R("opencode", B.github + 3.9, 2.6, "0 tokens billed", 0.3),
    ],
  },
  {
    who: "agy",
    lane: 2,
    steps: [
      R("agy", B.agents + 0.8, 2.6, "Starting: flaky e2e #91"),
      {
        t: B.agents + 4.3,
        for: 2.6,
        on: q("agents-row-agy"),
        say: "Running it in a browser",
        x: 0.35,
      },
      R("agy", B.skills + 2.4, 2.6, "Reproducing #91"),
    ],
  },
  {
    who: "kiro",
    lane: 2,
    steps: [
      R("kiro", B.sync + 2.5, 2.6, "Starting: Redis resize"),
      { t: B.usage + 1.2, for: 2.6, on: el.proj.infra, say: "Plan: 0 to destroy", x: 0.3 },
      R("kiro", B.models + 0.0, 2.6, "Applying the change"),
    ],
  },
  {
    who: "agy",
    lane: 2,
    steps: [
      R("agy", B.models + 3.6, 2.6, "Starting: CI cache fix"),
      {
        t: B.activity + 2.6,
        for: 2.6,
        on: q("activity-app-agy"),
        say: "Antigravity: 262 MB",
        x: 0.35,
      },
      R("agy", B.cleanup + 1.0, 2.6, "CI 3 min faster"),
    ],
  },
  {
    who: "opencode",
    lane: 2,
    steps: [
      R("opencode", B.cleanup + 4.6, 2.6, "Starting: changelog"),
      R("opencode", B.news + 3.1, 2.6, "Qwen running locally", 0.3),
      R("opencode", B.settings + 2.0, 2.6, "Changelog drafted"),
      { t: B.settings + 5.5, for: 2.6, on: el.proj.payments, say: "Opened PR #421", x: 0.3 },
    ],
  },

  // Lane 3: a fourth pair of hands
  {
    who: "gemini",
    lane: 3,
    steps: [
      R("gemini", 0.8, 2.6, "Starting: review #418"),
      { t: 4.3, for: 2.6, on: el.proj.auth, say: "Reading the OAuth flow", x: 0.3 },
      R("gemini", 7.8, 2.6, "PKCE verifier uses S256"),
      { t: 11.3, for: 2.4, on: el.rows.cursor, say: "Flagging overlap for Cursor", x: 0.35 },
    ],
  },
  {
    who: "codex",
    lane: 3,
    steps: [
      R("codex", 15.6, 2.6, "Starting: ledger_entries audit"),
      { t: 19.1, for: 2.6, on: el.reply0, say: "Reading onWebhook() too", x: 0.3, y: 0.3 },
      { t: 22.6, for: 2.6, on: el.proj.payments, say: "14 duplicate rows found", x: 0.3 },
      R("codex", 26.1, 1.6, "Done: audit attached"),
    ],
  },
  {
    who: "opencode",
    lane: 3,
    steps: [
      R("opencode", 29.6, 2.6, "Starting: document the dedupe"),
      { t: 33.1, for: 2.6, on: el.user1, say: "Reading the request", x: 0.4 },
      { t: 36.6, for: 2.6, on: el.fileClaim, say: "claimEvent() goes in the docs", x: 0.35 },
      R("opencode", 40.1, 2.4, "Spec: 409 on a replay"),
    ],
  },
  {
    who: "agy",
    lane: 3,
    steps: [
      R("agy", 43.6, 2.6, "Starting: CI for the replay test"),
      { t: 47.1, for: 2.6, on: el.fileTest, say: "Adding it to CI", x: 0.6 },
      R("agy", 50.6, 2.6, "Moving to rig-cloud"),
      R("agy", 54.1, 2.4, "CI runner on rig-cloud", 0.3),
    ],
  },
  {
    who: "kiro",
    lane: 3,
    steps: [
      R("kiro", 57.4, 2.6, "Starting: Redis plan review"),
      { t: 60.9, for: 2.6, on: el.proj.infra, say: "Checking cloud-infra state", x: 0.3 },
      R("kiro", 64.4, 2.6, "Plan: resize 1 node", 0.3),
      { t: 67.9, for: 2.4, on: el.rows.agy, say: "Handing off to Antigravity", x: 0.35 },
    ],
  },
  {
    who: "cursor",
    lane: 3,
    steps: [
      R("cursor", 71.6, 2.6, "Starting: KeysPage layout"),
      { t: 75.6, for: 2.6, on: el.rows.gemini, say: "Asking Gemini to look", x: 0.35 },
      R("cursor", 79.1, 2.4, "Layout done"),
      {
        t: 82.4,
        for: 2.2,
        on: q("agents-row-cursor"),
        say: "Signed in with my own login",
        x: 0.35,
      },
    ],
  },
  {
    who: "claude",
    lane: 3,
    steps: [
      R("claude", 86.4, 2.6, "Starting: replay test for refunds"),
      {
        t: 89.9,
        for: 2.8,
        on: q("skills-row-systematic-debugging"),
        say: "Using systematic debugging",
        x: 0.4,
      },
      { t: 93.6, for: 2.6, on: q("sync-row-stripe"), say: "My thread, already in Rig", x: 0.5 },
      R("claude", 97.1, 2.4, "Refunds test passes"),
    ],
  },
  {
    who: "cursor",
    lane: 3,
    steps: [
      R("cursor", 100.6, 2.6, "Starting: spec viewer UI"),
      { t: 104.1, for: 2.6, on: q("models-row-qwen3-4b"), say: "Qwen3 4B for quick edits", x: 0.4 },
      { t: 107.6, for: 2.6, on: q("activity-app-cursor"), say: "Cursor: 1.0 GB", x: 0.35 },
      R("cursor", 111.1, 2.0, "Viewer done"),
    ],
  },
  {
    who: "gemini",
    lane: 3,
    steps: [
      R("gemini", 114.4, 2.6, "Starting: review #421"),
      { t: 117.9, for: 2.6, on: q("news-card-claude"), say: "Claude's status: resolved", x: 0.4 },
      R("gemini", 121.4, 2.6, "The spec looks right"),
      { t: 124.9, for: 2.6, on: el.rows.local, say: "Commenting on the spec", x: 0.35 },
      R("gemini", 128.4, 2.4, "Approved #421"),
    ],
  },
];

// Turn the tasks into cursor tracks, pills, rings and "working" windows.
const AGENT_KEYS = ["claude", "codex", "gemini", "agy", "cursor", "opencode", "kiro"];
const TRACKS = { you: YOU };
const AWAKE = {};
const TOUCHES = [];
for (const key of AGENT_KEYS) {
  const tasks = AGENT_TASKS.filter((task) => task.who === key);
  const pts = [];
  AWAKE[key] = [];
  for (const task of tasks) {
    for (const s of task.steps) s.on ??= row(key);
    const first = task.steps[0];
    const last = task.steps[task.steps.length - 1];
    const start = first.t;
    const end = last.t + last.for;
    AWAKE[key].push({ s: start - 0.25, e: end + 0.35, lane: task.lane });
    // Hold still at the first stop while fading in.
    pts.push({
      t: start - 0.6,
      pt: at(first.on, first.x ?? 0.5, first.y ?? 0.5, 0.15, 0.3),
      lift: 0,
    });
    task.steps.forEach((s, i) => {
      const x = s.x ?? 0.5;
      const y = s.y ?? 0.5;
      const dx = s.dx ?? 0.2;
      pts.push({ t: s.t, pt: at(s.on, x, y, 0.15, 0.3), lift: i % 2 ? 0.035 : -0.035 });
      pts.push({ t: s.t + s.for, pt: at(s.on, Math.min(0.95, x + dx), y, 0.16, 0.3), lift: 0.004 });
      if (s.say)
        CHAT_WINDOWS.push({ key, s: s.t + 0.15, e: s.t + s.for, text: s.say, lane: task.lane });
      if (s.ring !== false)
        TOUCHES.push({ key, node: s.on, s: s.t, e: s.t + s.for, lane: task.lane });
    });
  }
  pts.sort((a, b) => a.t - b.t);
  TRACKS[key] = pts.length ? pts : [{ t: 0, pt: fixed(0.15, 0.3) }];
}
const TOUCH_NODES = [...new Set(TOUCHES.map((w) => w.node).filter(Boolean))];
for (const node of TOUCH_NODES) node.classList.add("ag-can");
const awakeAt = (key, t) => AWAKE[key]?.find((w) => t >= w.s && t < w.e);

// Each node and the classes FX may toggle on it, so classes turn off again.
const FX_KEYS = new Map();
for (const f of FX) {
  if (!FX_KEYS.has(f.node)) FX_KEYS.set(f.node, new Set());
  FX_KEYS.get(f.node).add(f.name);
}

const cursorEls = {};
for (const key of Object.keys(TRACKS)) {
  cursorEls[key] = { el: $(`mp-${key}`), pill: $(`pill-${key}`), prevX: 0.5 };
}

const chapterBtns = document.querySelectorAll("[data-chapter]");
const chFills = [0, 1, 2, 3, 4].map((i) => $(`ch-fill-${i}`));

function renderFilmAt(t, dt, nowSec) {
  // Chapters and caption
  let chapter = 0;
  for (let i = 0; i < 5; i++) {
    const start = CHAPTER_STARTS[i];
    const end = CHAPTER_STARTS[i + 1];
    const active = t >= start && t < end;
    if (active) chapter = i;
    cls(chapterBtns[i], "is-active", active);
    chapterBtns[i]?.setAttribute("aria-selected", String(active));
    if (chFills[i]) {
      const pct = t < start ? 0 : t >= end ? 100 : ((t - start) / (end - start)) * 100;
      chFills[i].style.width = `${pct.toFixed(1)}%`;
    }
  }
  txt(filmCaption, CAPTIONS[chapter]);

  // Hovers, open menus and dialogs, pages
  const fxOn = new Map();
  for (const f of FX) {
    if (t >= f.s && t < f.e) {
      if (!fxOn.has(f.node)) fxOn.set(f.node, new Set());
      fxOn.get(f.node).add(f.name);
    }
  }
  for (const [node, names] of FX_KEYS) {
    for (const name of names) cls(node, name, fxOn.get(node)?.has(name) ?? false);
  }

  // ---- 1. Linear and Jira status, the model, the composer ----
  const started = t >= B.linear + 2.95;
  cls(el.linStatus, "is-started", started);
  cls(el.linStatus, "c-prog", started);
  cls(el.linStatus, "c-todo", !started);
  txt(el.linStatusTxt, started ? "In progress" : "Todo");
  txt(el.tabTodo, started ? "2" : "3");
  txt(el.tabProg, started ? "2" : "1");
  const jiraMoved = t >= B.jira + 3.6;
  const jiraPill = q("jira-status-pill");
  cls(jiraPill, "is-started", jiraMoved);
  cls(jiraPill, "c-prog", jiraMoved);
  cls(jiraPill, "c-todo", !jiraMoved);
  txt(q("jira-status-txt"), jiraMoved ? "In Progress" : "To Do");
  txt(q("jira-tab-todo-n"), jiraMoved ? "2" : "3");
  txt(q("jira-tab-prog-n"), jiraMoved ? "2" : "1");

  const opus = t >= B.model + 2.85;
  cls(el.pkOpusCheck, "is-on", opus);
  cls(el.pkSonnetCheck, "is-on", !opus);
  txt(el.modelLabel, opus ? "Opus 5.5" : "Sonnet 5.5");

  const sent = t >= B.send + 2.4;
  const quoteOn = t >= B.slack + 6.0 && !sent;
  cls(el.quote, "is-off", !quoteOn);
  entrance(el.quote, quoteOn);
  let draft = "";
  if (t >= B.linear + 5.6 && !sent) {
    const typed = clamp((t - B.send - 0.1) / 1.2, 0, 1);
    draft = PREFILL + TYPED.slice(0, Math.floor(typed * TYPED.length));
  }
  txt(el.typed, draft);
  cls(el.typed?.parentElement, "has-text", draft.length > 0);
  cls(el.composer, "is-focused", draft.length > 0 || quoteOn);
  cls(el.send, "is-ready", draft.length > 0);

  // ---- 2. The turn: Ask first, the diff, the reply, the terminal ----
  const allowed = t >= B.ask + 2.35;
  cls(el.user1, "is-folded", !sent);
  cls(el.tools1, "is-folded", !sent);
  const working = sent && t < B.reply + 2.2;
  cls(el.tools1, "is-working", sent && !allowed);
  txt(
    el.tools1Label,
    t < B.work + 1.0
      ? "Working"
      : t < B.reply
        ? "Ran 2 commands, read 3 files"
        : "Ran 6 commands, read 4 files, edited 3 files",
  );
  cls(el.approval, "is-folded", !(t >= B.work + 1.0 && !allowed));
  cls(el.receipt, "is-folded", !allowed);
  cls(el.reply, "is-folded", t < B.reply);
  el.streamParts.forEach((part, i) => {
    cls(part, "is-pending", t < B.reply + 0.2 + i * 0.6);
  });
  cls(el.railActive, "is-on", sent);

  DIFF_LINES.forEach(([line, full], i) => {
    if (!line) return;
    const s = B.diff + 0.2 + i * 0.9;
    if (t < s) {
      txt(line, "");
      cls(line, "is-blank", true);
      cls(line, "is-typing", false);
    } else {
      const n = Math.max(1, Math.floor(clamp((t - s) / 0.7, 0, 1) * full.length));
      txt(line, full.slice(0, n));
      cls(line, "is-blank", false);
      cls(line, "is-typing", n < full.length);
    }
  });

  const cmdN = Math.floor(clamp((t - B.term - 1.3) / 1.1, 0, 1) * TERM_CMD.length);
  txt(el.termCmd, TERM_CMD.slice(0, cmdN));
  cls(el.term, "is-ran", t >= B.term + 2.5);
  el.termLines.forEach((line, i) => {
    cls(line, "is-pending", t < B.term + 2.7 + i * 0.45);
  });

  // Sidebar: a thread runs while its agent is on a task (Claude Code also during this turn)
  for (const key of AGENT_KEYS) {
    const on = Boolean(awakeAt(key, t)) || (key === "claude" && working);
    cls(row(key), "is-working", on);
  }
  txt(el.metaCodex, awakeAt("codex", t) ? "now" : "2m");
  txt(el.metaGemini, awakeAt("gemini", t) ? "now" : "4m");
  txt(el.metaAgy, awakeAt("agy", t) ? "now" : "6m");
  txt(el.metaKiro, awakeAt("kiro", t) ? "now" : "8m");

  // Rings on whatever an agent is working on (on a phone, only lane 0's agent shows)
  const touchNow = new Map();
  for (const w of TOUCHES) {
    if (t >= w.s && t < w.e && (!narrow || w.lane === 0)) touchNow.set(w.node, w.key);
  }
  for (const node of TOUCH_NODES) {
    const who = touchNow.get(node);
    cls(node, "ag-touch", Boolean(who));
    for (const key of AGENT_KEYS) cls(node, `ag-${key}`, who === key);
  }

  // ---- 3. Cloud computer: the whole app follows ----
  const onCloud = t >= B.cloud + 3.15;
  const waking = within(t, B.cloud + 3.15, B.cloud + 5.0);
  const arrived = t >= B.cloud + 5.0;
  cls(el.envBtn, "is-cloud-on", onCloud);
  cls(el.envBtn, "is-waking", waking);
  txt(el.envLabel, onCloud ? "rig-cloud" : "MacBook Pro");
  cls(el.envMacCheck, "is-on", !onCloud);
  cls(el.envCloudCheck, "is-on", onCloud);
  txt(el.macState, onCloud ? "Computer" : "In use");
  txt(el.cloudState, onCloud ? "In use" : "Cloud computer · wakes when you use it");
  ["claude", "codex", "gemini", "cursor", "agy", "kiro", "local"].forEach((key, i) => {
    const movedAt = B.cloud + 3.3 + i * 0.25;
    cls(el.rows[key], "is-moving", within(t, B.cloud + 3.15, movedAt));
    cls(el.rows[key], "is-cloud", t >= movedAt);
  });
  cls(el.sbComp, "is-cloud", onCloud);
  cls(el.sbComp, "is-waking", waking);
  txt(el.sbCompName, onCloud ? "rig-cloud" : "MacBook Pro");
  txt(
    el.sbCompNote,
    waking ? "Moving 7 threads…" : arrived ? "7 threads · Mac asleep" : "7 threads",
  );
  cls(el.cloudNote, "is-folded", !onCloud);
  cls(el.cloudNote, "is-waking", waking);
  if (el.cloudNoteTxt) {
    const note = arrived
      ? "Moved to <b>rig-cloud</b> with 4 uncommitted files. Your Mac can sleep."
      : "Moving this thread to <b>rig-cloud</b>…";
    if (el.cloudNoteTxt.dataset.v !== note) {
      el.cloudNoteTxt.dataset.v = note;
      el.cloudNoteTxt.innerHTML = note;
    }
  }
  cls(el.toolsCloud, "is-folded", t < B.cloud + 6.0);
  cls(el.footEnv, "is-off", !arrived);
  cls(el.chEnv, "is-off", !arrived);
  txt(el.termCwd, arrived ? "/workspaces/payments-core" : "~/code/payments-core");
  txt(
    el.commitHint,
    arrived
      ? "Commits and pushes from rig-cloud, so your Mac can stay asleep."
      : "Commit only here, or use Ship below to push and open a pull request.",
  );

  // ---- 4. Review, commit, ship, GitHub ----
  const claimOpen = t >= B.review + 1.35;
  const committed = t >= B.commit + 1.15;
  const shipped = t >= B.ship + 3.4;
  const checksDone = t >= B.github + 2.0;
  const fileCount = t < B.diff + 2.0 ? 2 : t < B.diff + 3.0 ? 3 : 4;
  const badge = committed ? "" : String(fileCount);
  txt(el.badge, badge);
  cls(el.badge, "is-off", !badge);
  entrance(el.badge, fileCount >= 3 && !committed, "is-bump");
  cls(el.fileTest, "is-gone", t < B.diff + 2.0 || committed);
  cls(el.fileSql, "is-gone", t < B.diff + 3.0 || committed);
  cls(el.fileStripe, "is-gone", committed);
  cls(el.fileStripe, "is-shut", claimOpen);
  cls(el.diff, "is-gone", committed || claimOpen);
  cls(el.fileClaim, "is-gone", committed);
  cls(el.fileClaim, "is-open-now", claimOpen);
  cls(el.claimDiff, "is-gone", !claimOpen || committed);
  cls(el.chEmpty, "is-shown", committed);
  cls(el.commit, "is-committed", committed);
  const where = arrived ? " on rig-cloud" : "";
  txt(
    el.commitLbl,
    committed ? `Committed 9c4e10b${where}` : `Commit all ${fileCount} files${where}`,
  );
  cls(el.ahead, "is-off", !committed || shipped);
  if (el.mergeLbl) {
    const want = committed ? "1 commit to merge into " : "Nothing to merge into ";
    if (!el.mergeLbl.textContent.startsWith(want)) el.mergeLbl.innerHTML = `${want}<b>main</b>`;
  }
  cls(el.mergeBtn, "is-disabled", !committed);
  cls(el.shipRow, "is-off", shipped);
  cls(el.pr, "is-off", !shipped);
  entrance(el.pr, shipped);
  cls(el.pr?.querySelector(".ra-pr-checks"), "is-pending", shipped && !checksDone);
  txt(el.prChecks, checksDone ? "3 passed" : "Checks running");
  cls(el.footPr, "is-off", !shipped);
  txt(
    skillsScopeLabel,
    within(t, B.skills + 4.5, pageEnd("skills")) ? "payments-core only" : "All projects",
  );
  const pq = q("palette-query");
  txt(pq, "ship".slice(0, Math.floor(clamp((t - B.palette - 1.0) / 0.6, 0, 1) * 4))); // Toasts (sonner): the newest one that's up
  let toast = "";
  for (const w of TOASTS) if (t >= w.s && t < w.e) toast = w.text;
  cls(el.toast, "is-visible", Boolean(toast));
  if (toast) txt(el.toastTxt, toast);

  // Narrow layout: Changes slides over the thread while the diff lands and for review + commit.
  cls(
    stage,
    "show-changes",
    narrow && (within(t, B.diff, B.reply) || within(t, B.review, B.palette)),
  );

  // Keep the newest message in view, like the thread's own scroll.
  if (el.col && el.stream) {
    const over = Math.max(0, el.col.offsetHeight - el.stream.clientHeight);
    const y = `translateY(${-over}px)`;
    if (el.col.style.transform !== y) el.col.style.transform = y;
  }

  // ---- Clicks: press the button, squish the cursor, ripple ----
  const clickState = new Map();
  for (const c of CLICKS) {
    const elapsed = t - c.at;
    const target = c.target();
    const pressing = elapsed >= 0 && elapsed <= 0.16;
    cls(target, "is-pressed", pressing);
    if (pressing) clickState.set(c.key, "squish");
    else if (elapsed > 0.16 && elapsed <= 0.5 && !clickState.has(c.key))
      clickState.set(c.key, "ripple");
  }

  // ---- Cursor chat pills ----
  for (const key of Object.keys(cursorEls)) {
    const pill = cursorEls[key].pill;
    if (!pill) continue;
    const chatSpan = pill.querySelector(".c-chat");
    const win = CHAT_WINDOWS.find((w) => w.key === key && t >= w.s && t <= w.e);
    if (!win || !chatSpan) {
      cls(pill, "is-chatting", false);
      cls(pill, "is-placeholder", false);
      continue;
    }
    const local = t - win.s;
    cls(pill, "is-chatting", true);
    if (local < 0.25) {
      cls(pill, "is-placeholder", true);
      txt(chatSpan, "…");
    } else {
      cls(pill, "is-placeholder", false);
      const typeDur = Math.min(0.9, (win.e - win.s) * 0.4);
      const n = clamp(Math.ceil(((local - 0.25) / typeDur) * win.text.length), 1, win.text.length);
      txt(chatSpan, win.text.slice(0, n));
    }
  }

  // ---- Cursor positions, tilt, right-edge flip, and agents coming and going ----
  if (rigWindow) {
    const winW = rigWindow.offsetWidth || 1440;
    const winH = rigWindow.offsetHeight || 880;
    let idx = 0;
    for (const key of Object.keys(cursorEls)) {
      const actor = cursorEls[key];
      const base = sampleTrack(TRACKS[key], t);
      const wob = key === "you" ? 0.0016 : 0.003;
      const x = base.x + Math.sin(nowSec * 1.5 + idx * 2.1) * wob;
      const y = base.y + Math.cos(nowSec * 1.2 + idx * 1.7) * wob;
      const vx = (x - actor.prevX) / Math.max(dt, 0.012);
      actor.prevX = x;
      const tilt = clamp(vx * 8.5, -7.5, 7.5);
      if (actor.el) {
        if (key !== "you") {
          const awake = awakeAt(key, t);
          cls(actor.el, "is-away", !awake || (narrow && awake.lane !== 0));
        }
        actor.el.style.transform = `translate3d(${(x * winW).toFixed(1)}px, ${(y * winH).toFixed(1)}px, 0) rotate(${tilt.toFixed(1)}deg)`;
        cls(actor.el, "is-right-edge", x > 0.8);
        const cs = clickState.get(key);
        cls(actor.el, "is-clicking", cs === "squish");
        if (cs === "squish") cls(actor.el, "is-burst", true);
        else if (!cs) cls(actor.el, "is-burst", false);
      }
      idx += 1;
    }
  }
}

// ---- Playback: play/pause, chapters, clicks in the window, off-screen pause ----
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const urlStart = Number.parseFloat(urlParams.get("t") || "");
let playhead = Number.isFinite(urlStart)
  ? clamp(urlStart, 0, FILM_DURATION - 0.05)
  : reduceMotion
    ? B.term + 4.0
    : 0.0;
// ?t=12&pause opens the demo paused at that moment.
let isPlaying = !reduceMotion && !urlParams.has("pause");
let filmOnScreen = true;
let lastFrameMs = performance.now();

const playToggleBtn = $("btn-play-toggle");
const playIconUse = document.querySelector("#play-icon use");

function setPlaying(on) {
  isPlaying = on;
  playIconUse?.setAttribute("href", on ? "#i-pause" : "#i-play");
  playToggleBtn?.setAttribute("aria-label", on ? "Pause the demo" : "Play the demo");
  cls(stage, "is-paused", !on);
}
setPlaying(isPlaying);

playToggleBtn?.addEventListener("click", () => setPlaying(!isPlaying));

for (const btn of chapterBtns) {
  btn.addEventListener("click", () => {
    playhead = CHAPTER_STARTS[Number(btn.dataset.chapter)];
    setPlaying(true);
  });
}

// Clicking something in the window jumps to that moment.
const JUMPS = [
  [el.slackIco, B.slack + 0.4],
  [el.linearIco, B.linear + 0.3],
  [el.jiraIco, B.jira + 0.4],
  [el.modelBtn, B.model + 0.4],
  [el.allow, B.ask],
  [el.termBtn, B.term + 0.4],
  [el.envBtn, B.cloud + 0.5],
  [el.fileClaim, B.review + 0.6],
  [el.commit, B.commit + 0.4],
  [el.ship, B.palette],
  [el.ghIco, B.github + 0.6],
  ...PAGES.map((name) => [el.nav[name], B[name] + 0.3]),
];
for (const [node, time] of JUMPS) {
  node?.addEventListener("click", () => {
    playhead = time;
  });
}
el.saveTokens?.addEventListener("click", () => el.saveTokens.classList.toggle("is-on"));

if (stage && "IntersectionObserver" in window) {
  new IntersectionObserver(
    (entries) => {
      filmOnScreen = entries[0]?.isIntersecting ?? true;
    },
    { threshold: 0.05 },
  ).observe(stage);
}

const viewFilm = stage;
const viewShot = $("view-shot");
for (const vb of document.querySelectorAll("[data-view-mode]")) {
  vb.addEventListener("click", () => {
    const mode = vb.dataset.viewMode;
    for (const other of document.querySelectorAll("[data-view-mode]")) {
      other.classList.toggle("is-active", other === vb);
    }
    viewFilm?.classList.toggle("is-hidden", mode !== "film");
    viewShot?.classList.toggle("is-hidden", mode !== "shot");
  });
}

// ============================================================================
// 4. Scene 02 — 4-Stop Draggable Feature Slider + Flex-Accordion
// ============================================================================
const MAX_STOP = 3;
const sliderRail = document.querySelector(".slider-rail");
const sliderFill = document.getElementById("slider-fill");
const sliderThumb = document.getElementById("slider-thumb");
const sliderCursor = document.getElementById("slider-cursor");
const slideLabels = document.querySelectorAll("[data-slide]");
const accPanels = document.querySelectorAll("[data-acc]");

const accSpring = { pos: 0, vel: 0, target: 0 };
let userDraggingSlider = false;
let lastSliderTouchAt = -10;
let autoSlideClock = 0;

function setSlideTarget(val, fromUser = false) {
  accSpring.target = clamp(val, 0, MAX_STOP);
  if (fromUser) {
    lastSliderTouchAt = performance.now() * 0.001;
    sliderCursor?.classList.add("is-user-dragging");
  }
}

function pointerToSlideValue(clientX) {
  if (!sliderRail) return 0;
  const r = sliderRail.getBoundingClientRect();
  if (r.width < 10) return 0;
  return clamp(((clientX - r.left) / r.width) * MAX_STOP, 0, MAX_STOP);
}

sliderThumb?.addEventListener("pointerdown", (e) => {
  userDraggingSlider = true;
  sliderThumb.setPointerCapture(e.pointerId);
  setSlideTarget(pointerToSlideValue(e.clientX), true);
});

sliderThumb?.addEventListener("pointermove", (e) => {
  if (!userDraggingSlider) return;
  const v = pointerToSlideValue(e.clientX);
  accSpring.vel = (v - accSpring.pos) * 14;
  accSpring.pos = v;
  setSlideTarget(v, true);
});

sliderThumb?.addEventListener("pointerup", () => {
  if (!userDraggingSlider) return;
  userDraggingSlider = false;
  const projected = accSpring.pos + accSpring.vel * 0.08;
  setSlideTarget(Math.round(clamp(projected, 0, MAX_STOP)), true);
});

sliderRail?.addEventListener("click", (e) => {
  if (e.target === sliderThumb) return;
  setSlideTarget(Math.round(pointerToSlideValue(e.clientX)), true);
});

for (const lbl of slideLabels) {
  lbl.addEventListener("click", () => setSlideTarget(Number(lbl.dataset.slide), true));
}
for (const panel of accPanels) {
  panel.addEventListener("click", () => setSlideTarget(Number(panel.dataset.acc), true));
}

// ============================================================================
// 5. Scene 03 — Glowing SVG Packet Shuttles
// ============================================================================
const hubSvg = document.querySelector(".hub-wires");
const wirePaths = Array.from(document.querySelectorAll(".hub-wires .wire"));
const hubTiles = Array.from(document.querySelectorAll("[data-hub-tile]"));
const packets = [];

if (hubSvg && wirePaths.length > 0) {
  const svgNS = "http://www.w3.org/2000/svg";
  for (let i = 0; i < 5; i++) {
    const dot = document.createElementNS(svgNS, "circle");
    dot.setAttribute("r", "3.5");
    dot.setAttribute("class", "wire-packet");
    hubSvg.appendChild(dot);
    packets.push({
      el: dot,
      wireIdx: (i * 2) % wirePaths.length,
      progress: i * 0.2,
      dir: i % 2 === 0 ? 1 : -1,
      speed: 0.54 + i * 0.06,
    });
  }
}

// ============================================================================
// 6. Master 60/120fps Loop
// ============================================================================
function masterTick(nowMs) {
  const dt = Math.min((nowMs - lastFrameMs) * 0.001, 0.05);
  lastFrameMs = nowMs;
  const nowSec = nowMs * 0.001;

  if (filmOnScreen) {
    if (isPlaying) {
      playhead += dt;
      if (playhead >= FILM_DURATION) playhead -= FILM_DURATION;
    }
    renderFilmAt(playhead, dt, nowSec);
  }

  // Scene 02 Flex-Accordion Spring (4 Stops)
  if (!userDraggingSlider && nowSec - lastSliderTouchAt > 6.5) {
    sliderCursor?.classList.remove("is-user-dragging");
    autoSlideClock += dt;
    if (autoSlideClock >= 4.0) {
      autoSlideClock = 0;
      accSpring.target = (Math.round(accSpring.target) + 1) % (MAX_STOP + 1);
    }
  }

  if (!userDraggingSlider) {
    stepSpring(accSpring, dt, 125, 17);
  }

  const pct = clamp((accSpring.pos / MAX_STOP) * 100, 0, 100);
  if (sliderFill) sliderFill.style.width = `${pct.toFixed(2)}%`;
  if (sliderThumb) sliderThumb.style.left = `${pct.toFixed(2)}%`;
  if (sliderCursor) sliderCursor.style.left = `${pct.toFixed(2)}%`;

  const activeStop = Math.round(clamp(accSpring.pos, 0, MAX_STOP));
  for (const lbl of slideLabels) {
    lbl.classList.toggle("is-active", Number(lbl.dataset.slide) === activeStop);
  }

  const isDesktopAccordion = window.innerWidth > 920;
  for (const panel of accPanels) {
    const i = Number(panel.dataset.acc);
    const weight = Math.max(0, 1 - Math.abs(accSpring.pos - i));
    panel.classList.toggle("is-expanded", i === activeStop);
    if (isDesktopAccordion) {
      panel.style.flexGrow = (0.48 + weight * 4.4).toFixed(3);
      const inner = panel.querySelector(".acc-inner");
      const spine = panel.querySelector(".acc-collapsed-spine");
      if (inner) inner.style.opacity = clamp((weight - 0.35) / 0.45, 0, 1).toFixed(2);
      if (spine) spine.style.opacity = clamp(1 - weight * 2.4, 0, 1).toFixed(2);
    } else {
      panel.style.flexGrow = "1";
      const inner = panel.querySelector(".acc-inner");
      if (inner) inner.style.opacity = "";
    }
  }

  // Scene 03 SVG Packets
  for (const pkt of packets) {
    const wire = wirePaths[pkt.wireIdx];
    if (!wire) continue;
    pkt.progress += dt * pkt.speed * pkt.dir;
    if (pkt.progress >= 1) {
      const tile = hubTiles[pkt.wireIdx];
      if (tile) {
        tile.classList.add("is-pinged");
        setTimeout(() => tile.classList.remove("is-pinged"), 320);
      }
      pkt.dir = -1;
      pkt.progress = 1;
    } else if (pkt.progress <= 0) {
      pkt.wireIdx = (pkt.wireIdx + 3) % wirePaths.length;
      pkt.dir = 1;
      pkt.progress = 0;
    }
    const len = wire.getTotalLength();
    const pt = wire.getPointAtLength(clamp(pkt.progress, 0, 1) * len);
    pkt.el.setAttribute("cx", pt.x.toFixed(1));
    pkt.el.setAttribute("cy", pt.y.toFixed(1));
  }

  requestAnimationFrame(masterTick);
}

requestAnimationFrame(masterTick);

// ============================================================================
// 7. Clean up Meter & Agent Search Filter
// ============================================================================
const cleanupTotal = document.getElementById("cleanup-total");
const cleanupBar = document.getElementById("cleanup-bar");
const scanInputs = document.querySelectorAll(".scan-rows input[type='checkbox']");
const MAX_CLEANUP_GB = 46.3;

for (const box of scanInputs) {
  box.addEventListener("change", () => {
    let sum = 0;
    for (const b of scanInputs) {
      if (b.checked) sum += Number.parseFloat(b.dataset.gb || "0");
    }
    if (cleanupTotal) cleanupTotal.textContent = `${sum.toFixed(1)} GB`;
    if (cleanupBar) cleanupBar.style.width = `${Math.round((sum / MAX_CLEANUP_GB) * 100)}%`;
  });
}

const agentSearch = document.getElementById("agent-search");
if (agentSearch) {
  agentSearch.addEventListener("input", () => {
    const q = agentSearch.value.trim().toLowerCase();
    for (const row of document.querySelectorAll("[data-agent]")) {
      const hay = `${row.dataset.agent} ${row.textContent}`.toLowerCase();
      row.classList.toggle("is-hidden", q.length > 0 && !hay.includes(q));
    }
  });
}
