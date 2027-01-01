#!/usr/bin/env node
// Builds the Android app: Rig's web UI (apps/web, the same one the desktop app shows) bundled into
// the native shell, then a signed release build.
//
//   node scripts/build-android.mjs          -> release/Rig-android-<version>.apk  (GitHub releases)
//   node scripts/build-android.mjs --play   -> release/Rig-android-<version>.aab  (Google Play)
//
// Both are the same app (ai.rigcode.mobile, same key, same versionCode from app.json), so people
// can move between them. The only difference: the APK checks GitHub for the next APK and offers
// it; the Play build never downloads updates itself (Play policy), Play updates it. See PLAY.md.
//
// Needs JDK 17 and the Android SDK (defaults to Homebrew paths; override JAVA_HOME / ANDROID_HOME).
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = join(root, "../web");
const { version } = JSON.parse(readFileSync(join(root, "app.json"), "utf8")).expo;
const env = {
  ...process.env,
  ANDROID_HOME: process.env.ANDROID_HOME ?? "/opt/homebrew/share/android-commandlinetools",
  JAVA_HOME:
    process.env.JAVA_HOME ?? "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home",
  CI: "1",
};
const play = process.argv.includes("--play");
// Read by src/updates.ts and inlined into the JS bundle. Always set, so a value left in the
// shell can't turn a GitHub APK into a Play build or the other way round.
env.EXPO_PUBLIC_RIG_DISTRIBUTION = play ? "play" : "github";
// WebView debugging is on only in development builds (App.tsx); drop the old switch for it.
delete env.EXPO_PUBLIC_WEBVIEW_DEBUG;
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, env, stdio: "inherit" });

// 1. The web UI with relative asset paths, so it loads from file:///android_asset/web/.
const webOut = join(root, ".web-dist");
rmSync(webOut, { recursive: true, force: true });
run("npx", ["vite", "build", "--base", "./", "--outDir", webOut, "--emptyOutDir"], webRoot);

// 1b. Make the page load from file:// without letting pages read files (App.tsx turns off
// allowFileAccessFromFileURLs). A file:// page has an opaque origin, so every CORS-mode load of
// its own files is refused: <script type="module">, crossorigin stylesheets and @font-face fonts.
// So the script becomes a classic deferred script (wrapped in a strict function, as a module would
// be scoped), crossorigin goes, and the fonts are inlined into the stylesheet as data: URLs.
{
  const html = join(webOut, "index.html");
  let page = readFileSync(html, "utf8");
  const scripts = [
    ...page.matchAll(/<script type="module" crossorigin src="\.\/([^"]+)"><\/script>/g),
  ];
  if (scripts.length !== 1) {
    console.error("Expected one module script in the web build's index.html.");
    process.exit(1);
  }
  const jsFile = join(webOut, scripts[0][1]);
  const js = readFileSync(jsFile, "utf8");
  if (/\bimport\.meta\b|^\s*(import|export)\b/m.test(js)) {
    console.error("The web build uses module features; it can't run as a classic script.");
    process.exit(1);
  }
  writeFileSync(jsFile, `(function(){"use strict";\n${js}\n})();\n`);
  // A syntax check: top-level await, for one, would break inside the wrapper.
  execFileSync(process.execPath, ["--check", jsFile], { stdio: "inherit" });
  page = page
    .replace(scripts[0][0], `<script defer src="./${scripts[0][1]}"></script>`)
    .replaceAll(" crossorigin", "");
  writeFileSync(html, page);
  for (const name of readdirSync(join(webOut, "assets")).filter((f) => f.endsWith(".css"))) {
    const css = join(webOut, "assets", name);
    writeFileSync(
      css,
      readFileSync(css, "utf8").replace(/url\(\.\/([^)]+\.woff2)\)/g, (_, font) => {
        const data = readFileSync(join(webOut, "assets", font)).toString("base64");
        return `url(data:font/woff2;base64,${data})`;
      }),
    );
  }
}

// 2. Native project from app.json (icons, permissions, cleartext LAN traffic, version).
// Cleartext stays allowed (usesCleartextTraffic): the phone reaches the computer on the Wi‑Fi by
// its IP address over ws:// and http://, and Android's network security config can only allow
// cleartext per domain name, not for private IP ranges. Rig doesn't rely on TLS for that hop: it
// protects the phone's traffic at the app level instead (end-to-end encryption, as on the relay;
// see apps/web/src/lib/connection.ts).
// The GitHub APK leaves out the Play update module (Google's Play Core library, not open source;
// AGENTS.md): autolinking skips it while package.json lists it as excluded, for this build only.
const pkgPath = join(root, "package.json");
const pkgText = readFileSync(pkgPath, "utf8");
if (!play) {
  const pkg = JSON.parse(pkgText);
  pkg.expo = {
    ...pkg.expo,
    autolinking: { ...pkg.expo?.autolinking, exclude: ["rig-play-update"] },
  };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  process.on("exit", () => writeFileSync(pkgPath, pkgText));
}
run("npx", ["expo", "prebuild", "--platform", "android", "--no-install"], root);
const props = join(root, "android/gradle.properties");
writeFileSync(
  props,
  readFileSync(props, "utf8").replace(
    /^org\.gradle\.jvmargs=.*$/m,
    "org.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1024m -Dfile.encoding=UTF-8",
  ),
);
const local = join(root, "android/local.properties");
if (!existsSync(local)) writeFileSync(local, `sdk.dir=${env.ANDROID_HOME}\n`);

// 2b. Sign with Rig's release key. Prebuild's template signs release builds with React Native's
// public debug key, which anyone can sign a fake update with, so refuse to build without ours.
// Key: RIG_ANDROID_KEYSTORE (default ~/.rig-android/rig-release.p12). Password:
// RIG_ANDROID_KEYSTORE_PASSWORD, or the macOS Keychain item "rig-android-keystore".
const keystore =
  process.env.RIG_ANDROID_KEYSTORE ?? join(homedir(), ".rig-android/rig-release.p12");
let storePass = process.env.RIG_ANDROID_KEYSTORE_PASSWORD;
if (!storePass && process.platform === "darwin") {
  try {
    storePass = execFileSync(
      "security",
      ["find-generic-password", "-a", "rig", "-s", "rig-android-keystore", "-w"],
      { encoding: "utf8" },
    ).trim();
  } catch {}
}
if (!existsSync(keystore) || !storePass) {
  console.error(`No release key. Put it at ${keystore} and set RIG_ANDROID_KEYSTORE_PASSWORD.`);
  process.exit(1);
}
env.RIG_ANDROID_KEYSTORE = keystore;
env.RIG_ANDROID_KEYSTORE_PASSWORD = storePass;
const gradle = join(root, "android/app/build.gradle");
const gradleText = readFileSync(gradle, "utf8");
if (!gradleText.includes("RIG_ANDROID_KEYSTORE")) {
  const signed = gradleText
    .replace(
      /signingConfigs \{\n/,
      `signingConfigs {
        rig {
            storeFile file(System.getenv("RIG_ANDROID_KEYSTORE"))
            storeType "pkcs12"
            storePassword System.getenv("RIG_ANDROID_KEYSTORE_PASSWORD")
            keyAlias "rig"
            keyPassword System.getenv("RIG_ANDROID_KEYSTORE_PASSWORD")
        }
`,
    )
    .replace(
      /(release \{[^}]*?)signingConfig signingConfigs\.debug/,
      "$1signingConfig signingConfigs.rig",
    );
  if (!signed.includes("signingConfig signingConfigs.rig")) {
    console.error("Couldn't set the release signing config in android/app/build.gradle.");
    process.exit(1);
  }
  writeFileSync(gradle, signed);
}

// 3. Into the app's assets.
const assets = join(root, "android/app/src/main/assets/web");
rmSync(assets, { recursive: true, force: true });
mkdirSync(dirname(assets), { recursive: true });
cpSync(webOut, assets, { recursive: true });

// 4. Release build: an APK for GitHub releases, an App Bundle for Play. The JS bundle is made
// again every time: it carries EXPO_PUBLIC_RIG_DISTRIBUTION, and Gradle doesn't see that change.
for (const dir of ["assets/react", "res/react", "sourcemaps/react"])
  rmSync(join(root, "android/app/build/generated", dir), { recursive: true, force: true });
run(
  "./gradlew",
  [play ? "bundleRelease" : "assembleRelease", "--console=plain"],
  join(root, "android"),
);
mkdirSync(join(root, "release"), { recursive: true });
const out = join(root, "release", `Rig-android-${version}.${play ? "aab" : "apk"}`);
copyFileSync(
  join(
    root,
    play
      ? "android/app/build/outputs/bundle/release/app-release.aab"
      : "android/app/build/outputs/apk/release/app-release.apk",
  ),
  out,
);

// 5. The Play build must not contain the self-update feed, and the APK must (that's how it
// updates). The bundle is Hermes bytecode, whose strings are stored as plain text.
const jsBundle = execFileSync(
  "unzip",
  ["-p", out, play ? "base/assets/index.android.bundle" : "assets/index.android.bundle"],
  { maxBuffer: 256 * 1024 * 1024 },
);
const hasFeed = jsBundle.includes("releases/latest/download/latest.json");
if (hasFeed === play) {
  console.error(
    play
      ? `${out} still checks GitHub for updates; Play doesn't allow that.`
      : `${out} doesn't check GitHub for updates; it would never update.`,
  );
  process.exit(1);
}

// 5b. Google's Play update library: in the Play build (that's how it updates), never in the APK.
const dex = execFileSync("unzip", ["-p", out, play ? "base/dex/*.dex" : "*.dex"], {
  maxBuffer: 512 * 1024 * 1024,
});
// R8 renames the library's classes; the name of Play's update service (AIDL) stays as it is.
const hasPlayCore = dex.includes(
  "com.google.android.play.core.appupdate.protocol.IAppUpdateService",
);
if (hasPlayCore !== play) {
  console.error(
    play
      ? `${out} is missing Google Play's update library; it would never offer updates.`
      : `${out} contains Google Play's update library; the GitHub APK must not.`,
  );
  process.exit(1);
}

// 6. Phones only take an update signed with the same key, so check it's ours before shipping.
// Play re-signs what it delivers with its own app signing key; this is the upload key there.
const RIG_CERT = "49e3e11b487f381d68572c3ee8bf0c03946606f76bbf631262f5c7c967056f91";
let certs;
if (play) {
  const keytool = join(env.JAVA_HOME, "bin/keytool");
  certs = execFileSync(keytool, ["-printcert", "-jarfile", out], { env, encoding: "utf8" })
    .replaceAll(":", "")
    .toLowerCase();
} else {
  const tools = join(env.ANDROID_HOME, "build-tools");
  const apksigner = join(tools, readdirSync(tools).sort().pop() ?? "", "apksigner");
  certs = execFileSync(apksigner, ["verify", "--print-certs", out], { env, encoding: "utf8" });
}
if (!certs.includes(RIG_CERT)) {
  console.error(`${out} isn't signed with Rig's release key:\n${certs}`);
  process.exit(1);
}
console.log(`\n${out}`);
