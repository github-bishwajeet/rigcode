#!/usr/bin/env node
// Builds the Android app: Rig's web UI (apps/web, the same one the desktop app shows) bundled into
// the native shell, then a release APK.
//
//   node scripts/build-android.mjs      -> release/Rig-android-<version>.apk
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
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, env, stdio: "inherit" });

// 1. The web UI with relative asset paths, so it loads from file:///android_asset/web/.
const webOut = join(root, ".web-dist");
rmSync(webOut, { recursive: true, force: true });
run("npx", ["vite", "build", "--base", "./", "--outDir", webOut, "--emptyOutDir"], webRoot);

// 2. Native project from app.json (icons, permissions, cleartext LAN traffic, version).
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

// 3. Into the APK's assets.
const assets = join(root, "android/app/src/main/assets/web");
rmSync(assets, { recursive: true, force: true });
mkdirSync(dirname(assets), { recursive: true });
cpSync(webOut, assets, { recursive: true });

// 4. Release APK.
run("./gradlew", ["assembleRelease", "--console=plain"], join(root, "android"));
mkdirSync(join(root, "release"), { recursive: true });
const apk = join(root, "release", `Rig-android-${version}.apk`);
copyFileSync(join(root, "android/app/build/outputs/apk/release/app-release.apk"), apk);

// 5. Phones only take an update signed with the same key, so check it's ours before shipping.
const RIG_CERT = "49e3e11b487f381d68572c3ee8bf0c03946606f76bbf631262f5c7c967056f91";
const tools = join(env.ANDROID_HOME, "build-tools");
const apksigner = join(tools, readdirSync(tools).sort().pop() ?? "", "apksigner");
const certs = execFileSync(apksigner, ["verify", "--print-certs", apk], { env, encoding: "utf8" });
if (!certs.includes(RIG_CERT)) {
  console.error(`${apk} isn't signed with Rig's release key:\n${certs}`);
  process.exit(1);
}
console.log(`\n${apk}`);
