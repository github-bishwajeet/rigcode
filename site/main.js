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
// 3. HERO STAGE: a 24s film of the real Rig window
//    Slack + Linear -> Ask first + parallel agents -> cloud computer -> commit + pull request
// ============================================================================
const FILM_DURATION = 24.0;
const CHAPTER_STARTS = [0.0, 6.4, 13.6, 18.0, 24.0];
const CAPTIONS = [
  "Pick up a Slack thread and a Linear issue from the rail beside the chat, and send them to the agent in one message.",
  "Ask first: you approve the edit, the diff lands in Changes, and other agents keep working in their own worktrees.",
  "Closing the lid? Move the thread to a free GitHub Codespace and keep going from your phone or the web.",
  "Commit the files, ship the pull request, and watch its checks, without leaving the thread.",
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
  ghIco: $("target-gh-ico"),
  ovSlack: $("ov-slack"),
  slack: $("modal-slack"),
  slackMsg: $("slack-msg"),
  slackAdd: $("target-slack-send"),
  slackTip: $("slack-tip"),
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
  },
  metaClaude: $("meta-claude"),
  metaCodex: $("meta-codex"),
  metaGemini: $("meta-gemini"),
  metaAgy: $("meta-agy"),
};

const DIFF_LINES = [
  [$("ud-ln-1"), "+  const claimed = await claimEvent(tx, evt.id);"],
  [$("ud-ln-2"), "+  if (!claimed) return { status: 200, deduped: true };"],
  [$("ud-ln-3"), "+  await chargeInvoice(tx, evt.data.object);"],
  [$("ud-ln-4"), "+  await markCharged(tx, evt.id);"],
];

const PREFILL = "Work on PAY-842: Duplicate Stripe charges when webhook retries overlap.";
const TYPED = " Add a replay test.";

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

// Where each cursor is, and when.
const TRACKS = {
  you: [
    { t: 0.0, pt: fixed(0.5, 0.62) },
    // Slack: open from the rail, add maya's message to the composer
    { t: 0.62, pt: at(el.slackIco, 0.5, 0.5, 0.71, 0.47), lift: -0.04 },
    { t: 0.9, pt: at(el.slackIco, 0.5, 0.5, 0.71, 0.47), lift: 0 },
    { t: 1.6, pt: fixed(0.55, 0.46), lift: 0.03 },
    { t: 2.05, pt: at(el.slackAdd, 0.5, 0.55, 0.78, 0.35), lift: -0.02 },
    { t: 2.45, pt: at(el.slackAdd, 0.5, 0.55, 0.78, 0.35), lift: 0 },
    // Linear: move PAY-842 to In progress, then Work on it
    { t: 2.85, pt: at(el.linearIco, 0.5, 0.5, 0.71, 0.53), lift: 0.03 },
    { t: 3.15, pt: at(el.linearIco, 0.5, 0.5, 0.71, 0.53), lift: 0 },
    { t: 3.85, pt: at(el.linStatus, 0.4, 0.55, 0.62, 0.42), lift: -0.03 },
    { t: 4.25, pt: at(el.linStatus, 0.4, 0.55, 0.62, 0.42), lift: 0 },
    { t: 4.6, pt: at(el.linWork, 0.5, 0.55, 0.68, 0.42), lift: -0.01 },
    { t: 4.85, pt: at(el.linWork, 0.5, 0.55, 0.68, 0.42), lift: 0 },
    // Finish the message and send it
    { t: 5.7, pt: at(el.send, 0.5, 0.5, 0.69, 0.86), lift: 0.04 },
    { t: 6.25, pt: at(el.send, 0.5, 0.5, 0.69, 0.86), lift: 0 },
    // Ask first: allow the edit
    { t: 7.6, pt: at(el.allow, 0.5, 0.55, 0.26, 0.6), lift: -0.04 },
    { t: 8.15, pt: at(el.allow, 0.5, 0.55, 0.26, 0.6), lift: 0 },
    { t: 9.4, pt: fixed(0.48, 0.8), lift: 0.03 },
    { t: 13.4, pt: fixed(0.5, 0.78), lift: 0 },
    // Move to the cloud computer
    { t: 14.0, pt: at(el.envBtn, 0.5, 0.55, 0.63, 0.04), lift: -0.05 },
    { t: 14.35, pt: at(el.envBtn, 0.5, 0.55, 0.63, 0.04), lift: 0 },
    { t: 15.0, pt: at(el.envCloud, 0.35, 0.5, 0.6, 0.16), lift: 0.02 },
    { t: 15.45, pt: at(el.envCloud, 0.35, 0.5, 0.6, 0.16), lift: 0 },
    { t: 17.4, pt: fixed(0.56, 0.5), lift: 0.03 },
    // Commit, then ship the pull request
    { t: 18.55, pt: at(el.commit, 0.42, 0.55, 0.86, 0.91), lift: -0.06 },
    { t: 19.0, pt: at(el.commit, 0.42, 0.55, 0.86, 0.91), lift: 0 },
    { t: 19.9, pt: at(el.ship, 0.45, 0.55, 0.8, 0.79), lift: -0.03 },
    { t: 20.4, pt: at(el.ship, 0.45, 0.55, 0.8, 0.79), lift: 0 },
    { t: 22.6, pt: fixed(0.62, 0.55), lift: 0.03 },
    { t: 24.0, pt: fixed(0.5, 0.62), lift: -0.03 },
  ],
  claude: [
    { t: 0.0, pt: fixed(0.36, 0.3) },
    { t: 6.4, pt: fixed(0.38, 0.4), lift: 0.02 },
    // Writes the change into the Changes panel once you allow it
    { t: 8.4, pt: at(el.diff, 0.25, 0.55, 0.78, 0.36), lift: -0.05 },
    { t: 10.2, pt: at(el.diff, 0.55, 0.85, 0.83, 0.44), lift: 0.01 },
    { t: 11.6, pt: at(el.branchBtn, 0.5, 0.6, 0.33, 0.7), lift: -0.04 },
    { t: 17.0, pt: fixed(0.4, 0.46), lift: 0.02 },
    { t: 24.0, pt: fixed(0.36, 0.3), lift: 0 },
  ],
  codex: [
    { t: 0.0, pt: at(el.rows.codex, 0.74, 0.5, 0.13, 0.17) },
    { t: 6.6, pt: at(el.rows.codex, 0.8, 0.5, 0.14, 0.17), lift: 0.01 },
    { t: 8.6, pt: fixed(0.3, 0.2), lift: 0.04 },
    { t: 10.6, pt: at(el.rows.codex, 0.74, 0.5, 0.13, 0.17), lift: -0.03 },
    { t: 24.0, pt: at(el.rows.codex, 0.74, 0.5, 0.13, 0.17), lift: 0 },
  ],
  gemini: [
    { t: 0.0, pt: at(el.rows.gemini, 0.72, 0.5, 0.13, 0.25) },
    { t: 7.4, pt: at(el.rows.gemini, 0.8, 0.5, 0.14, 0.25), lift: 0.01 },
    { t: 9.2, pt: fixed(0.15, 0.3), lift: -0.02 },
    { t: 11.6, pt: at(el.rows.gemini, 0.72, 0.5, 0.13, 0.25), lift: 0.01 },
    { t: 24.0, pt: at(el.rows.gemini, 0.72, 0.5, 0.13, 0.25), lift: 0 },
  ],
  agy: [
    { t: 0.0, pt: at(el.rows.agy, 0.72, 0.5, 0.13, 0.4) },
    { t: 8.2, pt: at(el.rows.agy, 0.8, 0.5, 0.14, 0.4), lift: 0.01 },
    { t: 10.0, pt: fixed(0.15, 0.45), lift: -0.02 },
    { t: 12.2, pt: at(el.rows.agy, 0.72, 0.5, 0.13, 0.4), lift: 0.01 },
    { t: 24.0, pt: at(el.rows.agy, 0.72, 0.5, 0.13, 0.4), lift: 0 },
  ],
};

const CLICKS = [
  { key: "you", at: 0.68, target: () => el.slackIco },
  { key: "you", at: 2.15, target: () => el.slackAdd },
  { key: "you", at: 2.9, target: () => el.linearIco },
  { key: "you", at: 3.95, target: () => el.linStatus },
  { key: "you", at: 4.65, target: () => el.linWork },
  { key: "you", at: 6.0, target: () => el.send },
  { key: "you", at: 7.85, target: () => el.allow },
  { key: "you", at: 14.05, target: () => el.envBtn },
  { key: "you", at: 15.1, target: () => el.envCloud },
  { key: "you", at: 18.65, target: () => el.commit },
  { key: "you", at: 20.0, target: () => el.ship },
];

const CHAT_WINDOWS = [
  { key: "you", s: 2.2, e: 2.8, text: "Added to my message" },
  { key: "you", s: 4.0, e: 4.6, text: "PAY-842 → In progress" },
  { key: "claude", s: 8.5, e: 10.4, text: "Claiming event_id first" },
  { key: "codex", s: 6.8, e: 8.6, text: "CREATE INDEX CONCURRENTLY" },
  { key: "gemini", s: 9.3, e: 11.4, text: "PR #418: PKCE looks right" },
  { key: "agy", s: 10.1, e: 12.0, text: "Redis failover 48/48 pass" },
  { key: "you", s: 15.7, e: 17.4, text: "Mac can sleep now" },
  { key: "you", s: 21.7, e: 23.4, text: "Checks passed" },
];

const cursorEls = {};
for (const key of Object.keys(TRACKS)) {
  cursorEls[key] = { el: $(`mp-${key}`), pill: $(`pill-${key}`), prevX: 0.5 };
}

const chapterBtns = document.querySelectorAll("[data-chapter]");
const chFills = [0, 1, 2, 3].map((i) => $(`ch-fill-${i}`));

function renderFilmAt(t, dt, nowSec) {
  // Chapters and caption
  let chapter = 0;
  for (let i = 0; i < 4; i++) {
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

  // ---- 1. Slack and Linear ----
  const slackOpen = within(t, 0.8, 2.45);
  cls(el.slackIco, "is-active-int", slackOpen);
  cls(el.ovSlack, "is-visible", slackOpen);
  cls(el.slack, "is-visible", slackOpen);
  cls(el.slackMsg, "is-hot", within(t, 1.45, 2.45));
  cls(el.slackAdd, "is-hot", within(t, 1.95, 2.15));
  cls(el.slackAdd, "is-done", t >= 2.15);
  cls(el.slackTip, "is-visible", within(t, 1.95, 2.3));

  const linearOpen = within(t, 3.0, 4.8);
  const started = t >= 4.05;
  cls(el.linearIco, "is-active-int", linearOpen);
  cls(el.ovLinear, "is-visible", linearOpen);
  cls(el.linear, "is-visible", linearOpen);
  cls(el.linIssue, "is-hot", within(t, 3.6, 4.8));
  cls(el.linWork, "is-hot", within(t, 4.45, 4.8));
  cls(el.linStatus, "is-started", started);
  cls(el.linStatus, "c-prog", started);
  cls(el.linStatus, "c-todo", !started);
  txt(el.linStatusTxt, started ? "In progress" : "Todo");
  txt(el.tabTodo, started ? "2" : "3");
  txt(el.tabProg, started ? "2" : "1");

  // Composer: Slack quote, Linear prefill, then typing, then send
  const sent = t >= 6.05;
  const quoteOn = t >= 2.45 && !sent;
  cls(el.quote, "is-off", !quoteOn);
  entrance(el.quote, quoteOn);
  let draft = "";
  if (t >= 4.85 && !sent) {
    const typed = clamp((t - 5.15) / 0.7, 0, 1);
    draft = PREFILL + TYPED.slice(0, Math.floor(typed * TYPED.length));
  }
  txt(el.typed, draft);
  cls(el.typed?.parentElement, "has-text", draft.length > 0);
  cls(el.composer, "is-focused", draft.length > 0 || quoteOn);
  cls(el.send, "is-ready", draft.length > 0);

  // ---- 2. The turn: Ask first, the diff, the reply ----
  cls(el.user1, "is-folded", !sent);
  cls(el.tools1, "is-folded", !sent);
  const working = t >= 6.05 && t < 12.2;
  cls(el.tools1, "is-working", working && t < 8.0);
  txt(
    el.tools1Label,
    t < 7.0
      ? "Working"
      : t < 10.4
        ? "Ran 2 commands, read 3 files"
        : "Ran 6 commands, read 4 files, edited 3 files",
  );
  const asking = within(t, 7.0, 8.0);
  const allowed = t >= 8.0;
  cls(el.approval, "is-folded", !asking);
  cls(el.receipt, "is-folded", !allowed);
  cls(el.reply, "is-folded", t < 10.4);
  el.streamParts.forEach((part, i) => {
    cls(part, "is-pending", t < 10.5 + i * 0.45);
  });
  cls(el.railActive, "is-on", sent);

  // Diff streams into Changes after Allow
  DIFF_LINES.forEach(([line, full], i) => {
    if (!line) return;
    const s = 8.3 + i * 0.5;
    if (t < s) {
      txt(line, "");
      cls(line, "is-blank", true);
      cls(line, "is-typing", false);
    } else {
      const n = Math.max(1, Math.floor(clamp((t - s) / 0.42, 0, 1) * full.length));
      txt(line, full.slice(0, n));
      cls(line, "is-blank", false);
      cls(line, "is-typing", n < full.length);
    }
  });

  // Sidebar: who's working right now
  cls(el.rows.claude, "is-working", working);
  cls(el.rows.codex, "is-working", within(t, 6.6, 10.6));
  cls(el.rows.gemini, "is-working", within(t, 7.4, 11.6));
  cls(el.rows.cursor, "is-working", within(t, 6.4, 13.4));
  cls(el.rows.agy, "is-working", within(t, 8.2, 12.2));
  txt(el.metaCodex, t >= 10.6 ? "now" : "2m");
  txt(el.metaGemini, t >= 11.6 ? "now" : "4m");
  txt(el.metaAgy, t >= 12.2 ? "now" : "6m");

  // ---- 3. Cloud computer ----
  const menuOpen = within(t, 14.15, 15.3);
  const onCloud = t >= 15.2;
  const waking = within(t, 15.2, 16.4);
  cls(el.envBtn, "is-open", menuOpen);
  cls(el.envMenu, "is-visible", menuOpen);
  cls(el.envCloud, "is-hot", within(t, 14.85, 15.3));
  cls(el.envBtn, "is-cloud-on", onCloud);
  cls(el.envBtn, "is-waking", waking);
  txt(el.envLabel, onCloud ? "rig-cloud" : "MacBook Pro");
  cls(el.envMacCheck, "is-on", !onCloud);
  cls(el.envCloudCheck, "is-on", onCloud);
  txt(el.macState, onCloud ? "Computer" : "In use");
  txt(el.cloudState, onCloud ? "In use" : "Cloud computer · wakes when you use it");

  // ---- 4. Commit and ship ----
  const committed = t >= 18.75;
  const shipped = t >= 20.15;
  const checksDone = t >= 21.7;
  const fileCount = t < 8.3 ? 2 : t < 9.6 ? 3 : 4;
  const badge = committed ? "" : String(fileCount);
  txt(el.badge, badge);
  cls(el.badge, "is-off", !badge);
  entrance(el.badge, fileCount >= 3 && !committed, "is-bump");
  cls(el.fileTest, "is-gone", t < 9.0 || committed);
  cls(el.fileSql, "is-gone", t < 9.6 || committed);
  cls(el.fileStripe, "is-gone", committed);
  cls(el.diff, "is-gone", committed);
  cls(el.fileClaim, "is-gone", committed);
  cls(el.chEmpty, "is-shown", committed);
  cls(el.commit, "is-committed", committed);
  txt(el.commitLbl, committed ? "Committed 9c4e10b" : `Commit all ${fileCount} files`);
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
  cls(el.ghIco, "is-active-int", within(t, 20.15, 22.6));

  // Toasts (sonner)
  const toast = within(t, 15.6, 17.6)
    ? "Moved this thread to rig-cloud. Your Mac can sleep."
    : within(t, 20.4, 22.6)
      ? "Opened pull request #419"
      : "";
  cls(el.toast, "is-visible", Boolean(toast));
  if (toast) txt(el.toastTxt, toast);

  // Narrow layout: Changes slides over the thread while the diff lands and for commit + ship.
  cls(stage, "show-changes", narrow && (within(t, 8.3, 10.4) || t >= 18.2));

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
    if (local < 0.18) {
      cls(pill, "is-placeholder", true);
      txt(chatSpan, "…");
    } else {
      cls(pill, "is-placeholder", false);
      const typeDur = Math.min(0.65, (win.e - win.s) * 0.45);
      const n = clamp(Math.ceil(((local - 0.18) / typeDur) * win.text.length), 1, win.text.length);
      txt(chatSpan, win.text.slice(0, n));
    }
  }

  // ---- Cursor positions, tilt and right-edge flip ----
  if (rigWindow) {
    const winW = rigWindow.offsetWidth || 1440;
    const winH = rigWindow.offsetHeight || 880;
    let idx = 0;
    for (const key of Object.keys(cursorEls)) {
      const actor = cursorEls[key];
      const base = sampleTrack(TRACKS[key], t);
      const x = base.x + Math.sin(nowSec * 1.5 + idx * 2.1) * 0.0016;
      const y = base.y + Math.cos(nowSec * 1.2 + idx * 1.7) * 0.0016;
      const vx = (x - actor.prevX) / Math.max(dt, 0.012);
      actor.prevX = x;
      const tilt = clamp(vx * 8.5, -7.5, 7.5);
      if (actor.el) {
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
    ? 11.9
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
  [el.slackIco, 0.6],
  [el.linearIco, 2.8],
  [el.allow, 7.4],
  [el.envBtn, 13.9],
  [el.commit, 18.4],
  [el.ship, 19.8],
  [el.ghIco, 20.2],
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
