// The site is static: downloads point at GitHub's "latest release" links, so it never needs a
// redeploy for a new version. This only picks the button for the visitor's system, shows the
// latest version number and copies install commands. No tracking.

// Rig on the web lives at app.rig.jeetstack.com. Rig 1.4.0 made browser pairing links on this
// address (https://rig.jeetstack.com/#pair=...); send those on with the fragment intact.
if (location.hash.startsWith("#pair=")) {
  location.replace(`https://app.rig.jeetstack.com/${location.hash}`);
}

const REPO = "github-bishwajeet/rigcode";
const LATEST = `https://github.com/${REPO}/releases/latest/download`;

const platform = (() => {
  const ua = navigator.userAgent;
  if (/android/i.test(ua)) return "android";
  if (/iphone|ipad|ipod/i.test(ua)) return "ios";
  if (/windows/i.test(ua)) return "windows";
  return "mac";
})();

const button = document.getElementById("primary-download");
if (button) {
  const label = button.querySelector("span");
  if (platform === "windows") {
    button.href = `${LATEST}/Rig-windows-x64.zip`;
    label.textContent = "Download for Windows";
  } else if (platform === "android") {
    button.href = `${LATEST}/Rig-android.apk`;
    label.textContent = "Download for Android";
  } else if (platform === "ios") {
    // No iPhone app yet: send people to the project instead of a file they can't open.
    button.href = `https://github.com/${REPO}`;
    label.textContent = "Rig runs on Mac and Windows";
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
    try {
      await navigator.clipboard.writeText(b.dataset.copy);
      b.textContent = "Copied";
      setTimeout(() => {
        b.textContent = "Copy";
      }, 1500);
    } catch {
      // The command stays selectable.
    }
  });
}
