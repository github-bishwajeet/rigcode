import Constants from "expo-constants";
import * as Linking from "expo-linking";
import { Platform } from "react-native";

/**
 * Which build this is: "play" for the Google Play build (`scripts/build-android.mjs --play`),
 * "github" for the APK on GitHub releases. Babel inlines the variable at build time.
 */
export const distribution: "play" | "github" =
  process.env.EXPO_PUBLIC_RIG_DISTRIBUTION === "play" ? "play" : "github";

/**
 * The APK from GitHub checks the release feed and offers the next APK. The Play build never does:
 * Play updates it, and Play doesn't allow apps that download their own updates. The feed address
 * is left out of that build entirely (the build script checks the bundle for it).
 */
const LATEST =
  process.env.EXPO_PUBLIC_RIG_DISTRIBUTION === "play"
    ? null
    : "https://github.com/github-bishwajeet/rigcode/releases/latest/download/latest.json";
const RELEASE_DOWNLOADS = "https://github.com/github-bishwajeet/rigcode/releases/download/";

type MobileAsset = {
  version: string;
  url: string;
  sha256?: string;
  size?: number;
};

type Manifest = {
  version: string;
  mobile?: {
    ios?: MobileAsset;
    android?: MobileAsset;
  };
};

function currentVersion(): string {
  return Constants.expoConfig?.version ?? Constants.nativeAppVersion ?? "0.0.0";
}

/** Semver-ish compare: positive if a > b. */
function cmp(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/**
 * Same release feed as Mac (`latest.json`). When a newer mobile build is published,
 * open its download URL so the phone stays on the same channel as desktop/web.
 */
export async function checkMobileUpdate(): Promise<{
  available: boolean;
  version?: string;
  url?: string;
}> {
  if (!LATEST) return { available: false };
  try {
    const res = await fetch(LATEST, { headers: { Accept: "application/json" } });
    if (!res.ok) return { available: false };
    const manifest = (await res.json()) as Manifest;
    const asset = Platform.OS === "ios" ? manifest.mobile?.ios : manifest.mobile?.android;
    if (!asset?.url || !asset.version) return { available: false };
    // Only Rig's own release downloads. (Android itself refuses an update that isn't signed
    // with the installed app's key, so a feed can't swap the app; it can only point elsewhere.)
    if (!asset.url.startsWith(RELEASE_DOWNLOADS)) return { available: false };
    if (cmp(asset.version, currentVersion()) <= 0) return { available: false };
    return { available: true, version: asset.version, url: asset.url };
  } catch {
    return { available: false };
  }
}

export async function openMobileUpdate(url: string) {
  await Linking.openURL(url);
}

export { currentVersion };
