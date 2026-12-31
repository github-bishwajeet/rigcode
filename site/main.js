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
// 3. HERO STAGE — 18.4s Authentic Rig Multi-Agent Engineering Story
// ============================================================================
const FILM_DURATION = 18.4;
const CHAPTER_STARTS = [0.0, 4.2, 9.4, 14.0, 18.4];

const rigWindow = document.getElementById("rig-window");
const filmCaption = document.getElementById("film-caption");

// Real Rig UI targets
const linearIco = document.getElementById("target-linear-ico");
const saveTokensBtn = document.getElementById("target-save-tokens");
const approvalCard = document.getElementById("approval-card");
const approvalReceipt = document.getElementById("approval-receipt");
const allowBtn = document.getElementById("target-allow-btn");
const agentReplyBlock = document.getElementById("agent-reply-block");
const branchBtn = document.getElementById("target-branch-btn");
const prToast = document.getElementById("pr-review-toast");
const aiReviewBtn = document.getElementById("target-ai-review-btn");
const thRowReview = document.getElementById("th-row-review");
const thRowCodex = document.getElementById("th-row-codex");
const metaClaude = document.getElementById("meta-claude");
const metaCodex = document.getElementById("meta-codex");
const metaReview = document.getElementById("meta-review");

const diffPane = document.getElementById("target-diff-pane");
const ud1 = document.getElementById("ud-ln-1");
const ud2 = document.getElementById("ud-ln-2");
const ud3 = document.getElementById("ud-ln-3");
const ud4 = document.getElementById("ud-ln-4");

const commitBtn = document.getElementById("target-commit-btn");
const shipPrBtn = document.getElementById("target-ship-pr-btn");
const mergeBtn = document.getElementById("target-merge-btn");
const mergeStatusLbl = document.getElementById("merge-status-lbl");
const changesBadgeNum = document.getElementById("changes-badge-num");

const DIFF_ADD_LINES = [
  "+export type Summary = { sub: Cents; disc: Cents; tax: Cents; total: Cents };",
  "+export function summarize(inv: Invoice): Summary {",
  "+  const disc = percentOf(base, inv.discountPercent);",
  "+  return { sub: base, disc, tax, total: base - disc + tax };",
];

const cursorEls = {
  claude: {
    el: document.getElementById("mp-claude"),
    pill: document.getElementById("pill-claude"),
    prevX: 0.32,
  },
  codex: {
    el: document.getElementById("mp-codex"),
    pill: document.getElementById("pill-codex"),
    prevX: 0.11,
  },
  gemini: {
    el: document.getElementById("mp-gemini"),
    pill: document.getElementById("pill-gemini"),
    prevX: 0.12,
  },
  you: {
    el: document.getElementById("mp-you"),
    pill: document.getElementById("pill-you"),
    prevX: 0.52,
  },
};

function ptOf(el, ox = 0.5, oy = 0.5, fbX = 0.5, fbY = 0.5) {
  if (!rigWindow || !el) return { x: fbX, y: fbY };
  const wr = rigWindow.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (wr.width < 20 || wr.height < 20 || r.width < 2) return { x: fbX, y: fbY };
  return {
    x: clamp((r.left - wr.left + r.width * ox) / wr.width, 0.02, 0.96),
    y: clamp((r.top - wr.top + r.height * oy) / wr.height, 0.04, 0.94),
  };
}

// 4-Actor Waypoint Choreography inside Authentic Rig App
const TRACKS = {
  you: [
    { t: 0.0, pt: () => ({ x: 0.5, y: 0.62 }) },
    // 1. Click Linear icon on right-gutter Integrations rail
    { t: 0.85, pt: () => ptOf(linearIco, 0.5, 0.5, 0.68, 0.5), lift: -0.04 },
    { t: 1.3, pt: () => ptOf(linearIco, 0.5, 0.5, 0.68, 0.5), lift: 0 },
    // 2. Click "Save tokens" leaf toggle in ThreadView header!
    { t: 2.25, pt: () => ptOf(saveTokensBtn, 0.5, 0.55, 0.62, 0.04), lift: -0.05 },
    { t: 3.6, pt: () => ptOf(saveTokensBtn, 0.5, 0.55, 0.62, 0.04), lift: 0 },
    // 3. Glide down to Amber ApprovalCard "✓ Allow" button!
    { t: 5.3, pt: () => ptOf(allowBtn, 0.5, 0.55, 0.28, 0.66), lift: 0.04 },
    { t: 7.2, pt: () => ptOf(allowBtn, 0.5, 0.55, 0.28, 0.66), lift: 0 },
    // 4. Incoming GitHub PR Review Request Toast -> Click "✦ AI review"!
    { t: 10.6, pt: () => ptOf(aiReviewBtn, 0.5, 0.55, 0.64, 0.92), lift: -0.04 },
    { t: 12.2, pt: () => ptOf(aiReviewBtn, 0.5, 0.55, 0.64, 0.92), lift: 0 },
    // 5. Glide to Right Changes Panel -> Click "Commit all 3 files", then "Ship pull request"!
    { t: 14.7, pt: () => ptOf(commitBtn, 0.45, 0.55, 0.84, 0.9), lift: -0.06 },
    { t: 15.5, pt: () => ptOf(commitBtn, 0.45, 0.55, 0.84, 0.9), lift: 0 },
    { t: 16.3, pt: () => ptOf(shipPrBtn, 0.45, 0.55, 0.79, 0.78), lift: -0.03 },
    { t: 17.5, pt: () => ptOf(shipPrBtn, 0.45, 0.55, 0.79, 0.78), lift: 0 },
    { t: 18.4, pt: () => ({ x: 0.5, y: 0.62 }), lift: -0.04 },
  ],
  claude: [
    { t: 0.0, pt: () => ({ x: 0.34, y: 0.34 }) },
    { t: 2.8, pt: () => ({ x: 0.38, y: 0.42 }), lift: 0.02 },
    // Streams unified diff in Changes panel after approval!
    { t: 5.8, pt: () => ptOf(diffPane, 0.25, 0.55, 0.78, 0.44), lift: -0.05 },
    { t: 7.9, pt: () => ptOf(diffPane, 0.35, 0.82, 0.8, 0.52), lift: 0.01 },
    // Points out "Branch from here" & saved tokens on its reply
    { t: 9.2, pt: () => ptOf(branchBtn, 0.5, 0.6, 0.36, 0.54), lift: -0.04 },
    { t: 15.0, pt: () => ({ x: 0.36, y: 0.48 }), lift: 0.02 },
    { t: 18.4, pt: () => ({ x: 0.34, y: 0.34 }), lift: 0 },
  ],
  codex: [
    { t: 0.0, pt: () => ptOf(thRowCodex, 0.7, 0.5, 0.11, 0.3) },
    { t: 6.5, pt: () => ptOf(thRowCodex, 0.74, 0.5, 0.12, 0.3), lift: 0.01 },
    { t: 8.4, pt: () => ptOf(mergeBtn, 0.45, 0.5, 0.78, 0.18), lift: -0.06 },
    { t: 12.0, pt: () => ptOf(thRowCodex, 0.7, 0.5, 0.11, 0.3), lift: 0.04 },
    { t: 18.4, pt: () => ptOf(thRowCodex, 0.7, 0.5, 0.11, 0.3), lift: 0 },
  ],
  gemini: [
    { t: 0.0, pt: () => ({ x: 0.1, y: 0.48 }) },
    { t: 10.7, pt: () => ({ x: 0.1, y: 0.48 }), lift: 0 },
    // Activates when You clicks "✦ AI review", checking out PR #218 in its own worktree!
    { t: 11.4, pt: () => ptOf(thRowReview, 0.68, 0.5, 0.11, 0.35), lift: -0.03 },
    { t: 15.6, pt: () => ptOf(thRowReview, 0.68, 0.5, 0.11, 0.35), lift: 0 },
    { t: 18.4, pt: () => ({ x: 0.1, y: 0.48 }), lift: 0.02 },
  ],
};

const CLICKS = [
  { key: "you", at: 0.92, target: () => linearIco },
  { key: "you", at: 2.35, target: () => saveTokensBtn },
  { key: "you", at: 5.45, target: () => allowBtn },
  { key: "you", at: 10.75, target: () => aiReviewBtn },
  { key: "you", at: 14.85, target: () => commitBtn },
  { key: "you", at: 16.45, target: () => shipPrBtn },
];

const CHAT_WINDOWS = [
  { key: "you", s: 2.5, e: 4.1, text: "Save tokens ON (-38%)" },
  { key: "claude", s: 6.0, e: 8.3, text: "Streaming invoice.ts diff" },
  { key: "codex", s: 8.5, e: 10.4, text: "Webhook worktree green ✓" },
  { key: "gemini", s: 11.55, e: 14.2, text: "PR #218: replay bug at L42!" },
  { key: "you", s: 16.6, e: 18.2, text: "Committed & shipped PR #219!" },
];

const chapterBtns = document.querySelectorAll("[data-chapter]");
const chFills = [
  document.getElementById("ch-fill-0"),
  document.getElementById("ch-fill-1"),
  document.getElementById("ch-fill-2"),
  document.getElementById("ch-fill-3"),
];

function renderFilmAt(t, dt, nowSec) {
  // 1. Chapter Scrubber Pills
  for (let i = 0; i < 4; i++) {
    const start = CHAPTER_STARTS[i];
    const end = CHAPTER_STARTS[i + 1];
    const active = t >= start && t < end;
    chapterBtns[i]?.classList.toggle("is-active", active);
    if (chFills[i]) {
      const pct = t < start ? 0 : t >= end ? 100 : ((t - start) / (end - start)) * 100;
      chFills[i].style.width = `${pct.toFixed(1)}%`;
    }
  }

  if (filmCaption) {
    if (t < 4.2) {
      filmCaption.textContent =
        "1. Pull Linear issue PEA-412 from the right-gutter rail and flip on Save tokens — keeping the same Opus model with 38% leaner context.";
    } else if (t < 9.4) {
      filmCaption.textContent =
        "2. Ask-first mode pauses with an amber prompt before editing invoice.ts — click Allow and watch the unified diff stream into Changes.";
    } else if (t < 14.0) {
      filmCaption.textContent =
        "3. A teammate requests a PR review on GitHub — click AI review to spawn Gemini CLI in a fresh worktree without touching your branch.";
    } else {
      filmCaption.textContent =
        "4. Stage and commit all 3 files, then click Ship pull request right inside Rig's Changes panel.";
    }
  }

  // 2. Linear Icon + Save Tokens Emerald Toggle
  linearIco?.classList.toggle("is-active-int", t >= 0.92 && t < 3.6);
  saveTokensBtn?.classList.toggle("is-on", t >= 2.35);

  // 3. Amber ApprovalCard -> Collapses into 1-line "✓ Allowed" receipt after click at 5.45s!
  const askingApproval = t >= 4.2 && t < 5.5;
  const approved = t >= 5.5;
  approvalCard?.classList.toggle("is-open", askingApproval);
  approvalReceipt?.classList.toggle("is-shown", approved);
  agentReplyBlock?.classList.toggle("is-pending-reply", t < 5.6);

  // 4. Unified Diff Streaming in Right Changes Panel (5.6s -> 7.9s)
  const diffWindows = [
    { s: 5.6, e: 6.15, el: ud1, txt: DIFF_ADD_LINES[0] },
    { s: 6.2, e: 6.75, el: ud2, txt: DIFF_ADD_LINES[1] },
    { s: 6.8, e: 7.35, el: ud3, txt: DIFF_ADD_LINES[2] },
    { s: 7.4, e: 7.95, el: ud4, txt: DIFF_ADD_LINES[3] },
  ];
  for (const dw of diffWindows) {
    if (!dw.el) continue;
    if (t < dw.s) {
      dw.el.textContent = "";
      dw.el.classList.add("is-blank");
    } else if (t < dw.e) {
      const chars = Math.max(1, Math.floor(((t - dw.s) / (dw.e - dw.s)) * dw.txt.length));
      dw.el.textContent = dw.txt.slice(0, chars);
      dw.el.classList.remove("is-blank");
    } else {
      dw.el.textContent = dw.txt;
      dw.el.classList.remove("is-blank");
    }
  }

  if (changesBadgeNum) {
    changesBadgeNum.textContent = t < 5.6 ? "1" : t < 14.85 ? "3" : "0";
  }

  // 5. GitHub PR Review Requested Toast -> Spawns Gemini AI Review Worktree in Sidebar!
  const showPrToast = t >= 9.4 && t < 10.85;
  prToast?.classList.toggle("is-visible", showPrToast);
  const spawnedReview = t >= 10.85;
  thRowReview?.classList.toggle("is-spawned", spawnedReview);
  if (metaReview) {
    metaReview.textContent = t < 12.8 ? "⑂ scanning" : "⑂ 1 bug";
  }
  if (metaCodex) {
    metaCodex.textContent = t < 8.4 ? "⑂ running" : "⑂ ready ✓";
    metaCodex.classList.toggle("text-emerald", t >= 8.4);
  }
  if (metaClaude) {
    metaClaude.textContent = t < 5.5 ? "⑂ ask" : t < 14.85 ? "⑂ +14 −3" : "⑂ clean";
  }

  // 6. Commit all 3 files & Ship Pull Request in Changes Panel
  const committed = t >= 14.88;
  const shipped = t >= 16.48;
  if (commitBtn) {
    commitBtn.classList.toggle("is-committed", committed);
    commitBtn.textContent = committed ? "✓ Committed a4f91c2" : "⊶ Commit all 3 files";
  }
  if (shipPrBtn) {
    shipPrBtn.classList.toggle("is-shipped", shipped);
    shipPrBtn.textContent = shipped ? "✓ PR #219 opened" : "⑂ Ship pull request";
  }
  if (mergeStatusLbl) {
    mergeStatusLbl.textContent = shipped
      ? "Shipped PR #219 · CI running"
      : committed
        ? "2 commits ahead of main"
        : "1 commit ahead of main";
  }

  // 7. Physical Button Depression & Click Shockwaves
  const clickStateByActor = new Map();
  for (const el of [linearIco, saveTokensBtn, allowBtn, aiReviewBtn, commitBtn, shipPrBtn]) {
    el?.classList.remove("is-pressed");
  }
  for (const c of CLICKS) {
    const elapsed = t - c.at;
    if (elapsed >= 0 && elapsed <= 0.18) {
      c.target()?.classList.add("is-pressed");
      clickStateByActor.set(c.key, "squish");
    } else if (elapsed > 0.18 && elapsed <= 0.5) {
      clickStateByActor.set(c.key, "ripple");
    }
  }

  // 8. Deterministic Morphing `/` Cursor Chat Pills
  for (const key of Object.keys(cursorEls)) {
    const pill = cursorEls[key].pill;
    if (!pill) continue;
    const chatSpan = pill.querySelector(".c-chat");
    const win = CHAT_WINDOWS.find((w) => w.key === key && t >= w.s && t <= w.e);
    if (!win || !chatSpan) {
      pill.classList.remove("is-chatting", "is-placeholder");
    } else {
      const local = t - win.s;
      pill.classList.add("is-chatting");
      if (local < 0.2) {
        pill.classList.add("is-placeholder");
        chatSpan.textContent = "Say something";
      } else {
        pill.classList.remove("is-placeholder");
        const typeDur = Math.min(0.7, (win.e - win.s) * 0.45);
        const n = clamp(Math.ceil(((local - 0.2) / typeDur) * win.text.length), 1, win.text.length);
        chatSpan.textContent = win.text.slice(0, n);
      }
    }
  }

  // 9. Update 4 Cursor Positions + Velocity Tilt + Right-Edge Flip
  if (rigWindow) {
    const winW = rigWindow.offsetWidth || 1100;
    const winH = rigWindow.offsetHeight || 556;
    let idx = 0;
    for (const key of Object.keys(cursorEls)) {
      const actor = cursorEls[key];
      const basePt = sampleTrack(TRACKS[key], t);
      const breathX = Math.sin(nowSec * 1.5 + idx * 2.1) * 0.0018;
      const breathY = Math.cos(nowSec * 1.2 + idx * 1.7) * 0.0018;
      const x = basePt.x + breathX;
      const y = basePt.y + breathY;

      const vx = (x - actor.prevX) / Math.max(dt, 0.012);
      actor.prevX = x;
      const tilt = clamp(vx * 8.5, -7.5, 7.5);

      if (actor.el) {
        const px = (x * winW).toFixed(1);
        const py = (y * winH).toFixed(1);
        actor.el.style.transform = `translate3d(${px}px, ${py}px, 0) rotate(${tilt.toFixed(1)}deg)`;
        actor.el.classList.toggle("is-right-edge", x > 0.84);

        const cs = clickStateByActor.get(key);
        actor.el.classList.toggle("is-clicking", cs === "squish");
        if (cs === "squish" && !actor.el.classList.contains("is-burst")) {
          actor.el.classList.add("is-burst");
        } else if (!cs) {
          actor.el.classList.remove("is-burst");
        }
      }
      idx += 1;
    }
  }
}

// Film Scrubber Controls
const urlStart = Number.parseFloat(urlParams.get("t") || "");
let playhead = Number.isFinite(urlStart) ? clamp(urlStart, 0, FILM_DURATION - 0.05) : 0.0;
let isPlaying = true;
let lastFrameMs = performance.now();

const playToggleBtn = document.getElementById("btn-play-toggle");
const playIcon = document.getElementById("play-icon");

playToggleBtn?.addEventListener("click", () => {
  isPlaying = !isPlaying;
  if (playIcon) playIcon.textContent = isPlaying ? "❚❚" : "▶";
});

for (const btn of chapterBtns) {
  btn.addEventListener("click", () => {
    playhead = CHAPTER_STARTS[Number(btn.dataset.chapter)];
    isPlaying = true;
    if (playIcon) playIcon.textContent = "❚❚";
  });
}

// Direct interactive clicks inside the Rig window jump to that exact moment!
saveTokensBtn?.addEventListener("click", () => {
  playhead = 2.3;
});
allowBtn?.addEventListener("click", () => {
  playhead = 5.4;
});
aiReviewBtn?.addEventListener("click", () => {
  playhead = 10.7;
});
commitBtn?.addEventListener("click", () => {
  playhead = 14.8;
});
shipPrBtn?.addEventListener("click", () => {
  playhead = 16.4;
});

const viewFilm = document.getElementById("view-film");
const viewShot = document.getElementById("view-shot");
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
// 4. Scene 02 — 4-Stop Draggable Intelligence Slider + Flex-Accordion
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

  if (isPlaying) {
    playhead += dt;
    if (playhead >= FILM_DURATION) playhead -= FILM_DURATION;
  }

  renderFilmAt(playhead, dt, nowSec);

  // Scene 02 Flex-Accordion Spring (4 Intelligent Stops)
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
