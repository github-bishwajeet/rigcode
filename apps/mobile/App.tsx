import { ClerkProvider, useAuth, useSSO, useUser } from "@clerk/expo";
import AsyncStorage from "@react-native-async-storage/async-storage";
import Constants from "expo-constants";
import * as Linking from "expo-linking";
import * as Speech from "expo-speech";
import { ExpoSpeechRecognitionModule as Recognizer } from "expo-speech-recognition";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as WebBrowser from "expo-web-browser";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Alert,
  AppState,
  BackHandler,
  Keyboard,
  Platform,
  useColorScheme,
  View,
} from "react-native";
import { SafeAreaProvider, useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import { RigPlayUpdate } from "./modules/rig-play-update";
import { findDesktopForAccount } from "./src/discover";
import { ScanScreen } from "./src/screens/ScanScreen";
import { tokenCache } from "./src/tokenCache";
import { checkMobileUpdate, distribution, openMobileUpdate } from "./src/updates";

/**
 * Rig on the phone is the desktop UI itself: apps/web, built into the app (copied to
 * android_asset/web by scripts/build-android.mjs) and shown full screen. This shell only adds what
 * a web page can't do: camera QR scanning, Google/GitHub sign-in (Google blocks OAuth inside web
 * views), finding the Mac on Wi‑Fi, system bars and the back button. See apps/web/src/lib/native.ts.
 */

WebBrowser.maybeCompleteAuthSession();
void SplashScreen.preventAutoHideAsync().catch(() => {});

const CLERK_KEY = (process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY ?? "").trim();
const OAUTH_REDIRECT = "ai.rigcode.mobile://callback";
const VERSION = Constants.expoConfig?.version ?? "0.0.0";
const WEB_UI =
  Platform.OS === "android" ? "file:///android_asset/web/index.html" : "web/index.html";
/** The bundled UI's own files (on iOS, the app bundle's file:// folder). */
const isOwnPage = (url: string) =>
  url.startsWith(Platform.OS === "android" ? "file:///android_asset/web/" : "file://");

type Account = { signedIn: boolean; userId: string | null; email: string | null };

type ClerkApi = {
  isSignedIn: boolean;
  userId: string | null | undefined;
  email?: string | null;
  getToken: (opts?: { skipCache?: boolean }) => Promise<string | null>;
  signOut: () => Promise<void>;
  /** Deletes the Clerk user itself (Clerk's "users can delete their accounts" setting). */
  deleteUser: () => Promise<void>;
  start: (which: "google" | "github") => Promise<void>;
};

export default function App() {
  useEffect(() => {
    // The Play build never downloads updates itself: it asks Google Play (in-app updates), on
    // launch and whenever Rig comes back to the front. Play shows its prompt and the download;
    // Rig offers the restart once it's in.
    if (distribution === "play") {
      const play = RigPlayUpdate;
      if (!play) return;
      let asked = false;
      const downloaded = play.addListener("onDownloaded", () => {
        if (asked) return;
        asked = true;
        Alert.alert("Update ready", "Restart Rig to finish updating.", [
          { text: "Later", style: "cancel", onPress: () => (asked = false) },
          { text: "Restart", onPress: () => play.complete() },
        ]);
      });
      play.check();
      const front = AppState.addEventListener("change", (s) => s === "active" && play.check());
      return () => {
        downloaded.remove();
        front.remove();
      };
    }
    void (async () => {
      const u = await checkMobileUpdate();
      if (u.available && u.url && u.version) {
        Alert.alert("Update available", `Rig ${u.version} is out. Download it now?`, [
          { text: "Later", style: "cancel" },
          { text: "Download", onPress: () => void openMobileUpdate(u.url as string) },
        ]);
      }
    })();
  }, []);

  return (
    <SafeAreaProvider>
      {CLERK_KEY.startsWith("pk_") ? (
        <ClerkProvider publishableKey={CLERK_KEY} tokenCache={tokenCache}>
          <ShellWithClerk />
        </ClerkProvider>
      ) : (
        <Shell clerk={null} />
      )}
    </SafeAreaProvider>
  );
}

function ShellWithClerk() {
  const { isSignedIn, getToken, signOut, userId } = useAuth();
  const { user } = useUser();
  const { startSSOFlow } = useSSO();
  const clerk: ClerkApi = {
    isSignedIn: Boolean(isSignedIn),
    userId,
    email: user?.primaryEmailAddress?.emailAddress ?? null,
    getToken: async (opts) => (await getToken(opts)) ?? null,
    signOut: async () => {
      await signOut();
    },
    deleteUser: async () => {
      if (!user) throw new Error("Sign in again, then retry.");
      if (!user.deleteSelfEnabled)
        throw new Error("Account deletion is turned off. Delete it from rig.jeetstack.com.");
      await user.delete();
      await signOut().catch(() => {});
    },
    start: async (which) => {
      await WebBrowser.warmUpAsync().catch(() => {});
      const made = Linking.createURL("callback", { scheme: "ai.rigcode.mobile" });
      const { createdSessionId, setActive, authSessionResult } = await startSSOFlow({
        strategy: which === "google" ? "oauth_google" : "oauth_github",
        redirectUrl: made.includes("://") ? made : OAUTH_REDIRECT,
      });
      if (authSessionResult?.type === "cancel" || authSessionResult?.type === "dismiss")
        throw new Error("Sign-in was cancelled");
      if (createdSessionId && setActive) await setActive({ session: createdSessionId });
      else throw new Error("Sign-in didn't finish. Try again.");
    },
  };
  return <Shell clerk={clerk} />;
}

type Call = { id: string; method: string; args: Record<string, unknown> };

const isPairLink = (url: string) => /^(rigcode|ai\.rigcode\.mobile):\/\/pair/.test(url);

/**
 * Links that may leave the app: web pages and email. Anything else (intent:, content:, other
 * apps' schemes, javascript:) is dropped, so a link in a thread can't start another app's screen.
 */
const isOpenableLink = (url: string) => /^(https?:\/\/|mailto:)/i.test(url);

/**
 * The bridge answers only Rig's own page, the bundled UI. On Android the event's url is the origin
 * of the frame that posted: "null" for the file:// page (file pages get an opaque origin once
 * allowFileAccessFromFileURLs is off), or a site's origin. Messages from iframes never get here
 * (patches/react-native-webview drops them natively), and the main frame can only ever show the
 * bundled UI (onShouldStartLoadWithRequest), so a web origin here means something is wrong.
 */
const fromOwnPage = (url: string | undefined) =>
  url === "null" || (!!url && url.startsWith("file://"));

function Shell({ clerk }: { clerk: ClerkApi | null }) {
  const web = useRef<WebView>(null);
  // The phone's light/dark setting; the page reports its own theme through setStatusBar.
  const scheme = useColorScheme();
  const [dark, setDark] = useState(scheme !== "light");
  const [scan, setScan] = useState<{ id: string } | null>(null);
  const insets = useSafeAreaInsets();
  // Edge-to-edge Android doesn't resize the web view for the keyboard; lift the page above it.
  const [keyboard, setKeyboard] = useState(0);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (e) =>
      setKeyboard(e.endCoordinates.height),
    );
    const hide = Keyboard.addListener("keyboardDidHide", () => setKeyboard(0));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  // Clerk's API object is rebuilt every render; async bridge calls read the latest one here.
  const clerkRef = useRef(clerk);
  clerkRef.current = clerk;

  const send = useCallback((js: string) => web.current?.injectJavaScript(`${js};true;`), []);
  const reply = useCallback(
    (id: string, ok: boolean, value: unknown) =>
      send(
        `window.__rigNative&&window.__rigNative.reply(${JSON.stringify(id)},${ok},${JSON.stringify(value ?? null)})`,
      ),
    [send],
  );
  const emit = useCallback(
    (name: string, data?: unknown) =>
      send(
        `window.__rigNative&&window.__rigNative.event(${JSON.stringify(name)},${JSON.stringify(data ?? null)})`,
      ),
    [send],
  );

  const account = (): Account => {
    const c = clerkRef.current;
    return { signedIn: !!c?.isSignedIn, userId: c?.userId ?? null, email: c?.email ?? null };
  };

  /** Clerk's hooks catch up a render after sign-in/out; wait for them. */
  const settle = async (signedIn: boolean) => {
    for (let i = 0; i < 50 && !!clerkRef.current?.isSignedIn !== signedIn; i++)
      await new Promise((r) => setTimeout(r, 100));
    return account();
  };

  const handlers: Record<string, (args: Record<string, unknown>, id: string) => Promise<unknown>> =
    {
      scanQr: async (_args, id) => {
        setScan({ id });
        return undefined; // answered when the scan screen closes
      },
      account: async () => account(),
      signIn: async (args) => {
        const c = clerkRef.current;
        if (!c) throw new Error("Sign-in isn't set up in this build.");
        if (!c.isSignedIn) await c.start(args.provider === "github" ? "github" : "google");
        return settle(true);
      },
      signOut: async () => {
        await clerkRef.current?.signOut();
        return settle(false);
      },
      token: async () => {
        const c = clerkRef.current;
        return c?.isSignedIn ? c.getToken({ skipCache: true }) : null;
      },
      discover: async () => {
        const c = clerkRef.current;
        if (!c?.isSignedIn || !c.userId) return null;
        const hit = await findDesktopForAccount(c.userId);
        return hit
          ? {
              host: hit.host,
              port: hit.info.port || 4580,
              name: hit.info.name.replace(/\.local$/, ""),
            }
          : null;
      },
      deleteAccount: async () => {
        const c = clerkRef.current;
        if (!c?.isSignedIn) throw new Error("Sign in first.");
        await c.deleteUser();
        return settle(false);
      },
      openUrl: async (args) => {
        const url = String(args.url ?? "");
        if (!isOpenableLink(url)) throw new Error("Rig only opens web and email links.");
        await Linking.openURL(url);
        return true;
      },
      setStatusBar: async (args) => {
        setDark(args.dark !== false);
        return true;
      },
      exitApp: async () => {
        BackHandler.exitApp();
        return true;
      },
      // Read aloud: Android's WebView has no Web Speech, so the page asks the phone to speak.
      // Answers when it's done, stopped or failed, so the page can reset its button.
      speak: (args) =>
        new Promise<boolean>((resolve) => {
          Speech.stop();
          Speech.speak(String(args.text ?? "").slice(0, Speech.maxSpeechInputLength), {
            rate: typeof args.rate === "number" ? args.rate : 1,
            onDone: () => resolve(true),
            onStopped: () => resolve(false),
            onError: () => resolve(false),
          });
        }),
      stopSpeaking: async () => {
        await Speech.stop();
        return true;
      },
      // Voice input with the phone's own recognizer. Words so far go to the page as "speech"
      // events; the answer is the final text ("" when nothing was heard).
      listen: async (args) => {
        const perm = await Recognizer.requestPermissionsAsync();
        if (!perm.granted)
          throw new Error(
            "Rig needs the microphone for voice input. Allow it in your phone's settings.",
          );
        if (!Recognizer.isRecognitionAvailable())
          throw new Error("Voice input isn't available on this phone.");
        return new Promise<string>((resolve, reject) => {
          let heard = "";
          const subs = [
            Recognizer.addListener("result", (e) => {
              heard = e.results[0]?.transcript ?? heard;
              emit("speech", { text: heard, final: e.isFinal });
            }),
            Recognizer.addListener("error", (e) => {
              done();
              // Silence or a stop isn't a failure: whatever was heard is the answer.
              if (["aborted", "no-speech", "speech-timeout"].includes(e.error)) resolve(heard);
              else reject(new Error(e.message || "Voice input stopped."));
            }),
            Recognizer.addListener("end", () => {
              done();
              resolve(heard);
            }),
          ];
          const done = () => {
            for (const sub of subs) sub.remove();
          };
          Recognizer.start({
            lang: typeof args.lang === "string" ? args.lang : "en-US",
            interimResults: true,
            continuous: false,
          });
        });
      },
      stopListening: async () => {
        Recognizer.stop();
        return true;
      },
    };

  const onMessage = (e: WebViewMessageEvent) => {
    if (!fromOwnPage(e.nativeEvent.url)) {
      console.warn(`Ignored a bridge call from ${e.nativeEvent.url}`);
      return;
    }
    let call: Call;
    try {
      call = JSON.parse(e.nativeEvent.data) as Call;
    } catch {
      return;
    }
    if (!call || typeof call.id !== "string" || typeof call.method !== "string") return;
    const fn = Object.hasOwn(handlers, call.method) ? handlers[call.method] : undefined;
    if (!fn) return reply(call.id, false, `Unknown call ${call.method}`);
    fn(call.args ?? {}, call.id).then(
      (value) => {
        if (call.method !== "scanQr") reply(call.id, true, value);
      },
      (err: unknown) => reply(call.id, false, err instanceof Error ? err.message : String(err)),
    );
  };

  // Android back goes to the page first (close drawer, leave a page…); it exits when done.
  useEffect(() => {
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (scan) {
        reply(scan.id, true, null);
        setScan(null);
      } else emit("back");
      return true;
    });
    return () => sub.remove();
  }, [scan, emit, reply]);

  // The page follows the phone's theme when set to System (the web view's own media query can lag).
  useEffect(() => {
    if (scheme) emit("scheme", { dark: scheme === "dark" });
  }, [scheme, emit]);

  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => {
      if (s === "active") emit("resume");
    });
    return () => sub.remove();
  }, [emit]);

  // rigcode://pair?… links (from another app's QR reader) pair the same way as scanning here.
  // While the app is open they're handed to the page as an event.
  useEffect(() => {
    const sub = Linking.addEventListener("url", ({ url }) => {
      if (!isPairLink(url)) return;
      send(`window.__rigNative&&window.__rigNative.event("pair",${JSON.stringify(url)})`);
    });
    return () => sub.remove();
  }, [send]);

  // Read before the web view exists: pairing saved by the old native screens (≤ 0.6.53), and the
  // pair link that opened the app, if any. Both go in before the page's own scripts run (the page
  // reads `__rigPairLink` once at start); an event sent now would reach no page.
  const [boot, setBoot] = useState<{ legacyPair: string | null; pairLink: string | null }>();
  useEffect(() => {
    void Promise.all([
      AsyncStorage.getItem("rig.pair").catch(() => null),
      Linking.getInitialURL().catch(() => null),
    ]).then(([legacyPair, initial]) =>
      setBoot({ legacyPair, pairLink: initial && isPairLink(initial) ? initial : null }),
    );
  }, []);

  // Android may kill the web view's renderer while Rig is in the background (and iOS its content
  // process). The dead view stays blank, so mount a fresh one.
  const [webKey, setWebKey] = useState(0);
  const restartWeb = useCallback(() => {
    setScan(null); // the call it would answer died with the old page
    setWebKey((k) => k + 1);
  }, []);

  const bg = dark ? "#0a0a0a" : "#ffffff";
  if (!boot) return <View style={{ flex: 1, backgroundColor: bg }} />;

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: bg,
        paddingTop: insets.top,
        paddingLeft: insets.left,
        paddingRight: insets.right,
        paddingBottom: Math.max(insets.bottom, keyboard),
      }}
    >
      <StatusBar style={dark ? "light" : "dark"} />
      <WebView
        key={webKey}
        ref={web}
        source={{ uri: WEB_UI }}
        style={{ flex: 1, backgroundColor: bg }}
        // Every navigation reaches onShouldStartLoadWithRequest below, which is the real allow-list.
        // A narrower list here wouldn't be stricter: react-native-webview hands URLs that miss it
        // straight to Linking.openURL, whatever their scheme.
        originWhitelist={["*"]}
        // The UI is the bundled file:///android_asset/web/; nothing else is read from files. The
        // page's own scripts, styles and fonts are classic same-folder loads (see
        // scripts/build-android.mjs), so pages don't need to read other files or other sites.
        allowFileAccess
        allowFileAccessFromFileURLs={false}
        allowUniversalAccessFromFileURLs={false}
        // The page talks to the Mac over ws:// and loads its images over http://. A file:// page
        // isn't "secure", so this blocks nothing Rig uses; it keeps https pages from pulling in
        // http content if one ever loads.
        mixedContentMode="never"
        domStorageEnabled
        javaScriptEnabled
        // The News page's Events tab asks where the phone is; Android asks the user first.
        geolocationEnabled
        setSupportMultipleWindows={false}
        overScrollMode="never"
        bounces={false}
        keyboardDisplayRequiresUserAction={false}
        injectedJavaScriptBeforeContentLoaded={`window.rigNativeShell=${JSON.stringify({
          platform: Platform.OS,
          version: VERSION,
          legacyPair: boot.legacyPair,
          dark: scheme ? scheme === "dark" : null,
        })};${boot.pairLink ? `window.__rigPairLink=${JSON.stringify(boot.pairLink)};` : ""}true;`}
        onMessage={onMessage}
        onLoadEnd={() => {
          void SplashScreen.hideAsync().catch(() => {});
          // The page moves the old screens' pairing into its own storage as it starts, so the
          // old copy can go (it was a plain AsyncStorage entry).
          if (boot.legacyPair) void AsyncStorage.removeItem("rig.pair").catch(() => {});
          // Both are used once: a reloaded page mustn't pair again.
          if (boot.legacyPair || boot.pairLink) setBoot({ legacyPair: null, pairLink: null });
        }}
        onRenderProcessGone={restartWeb}
        onContentProcessDidTerminate={restartWeb}
        onShouldStartLoadWithRequest={(req) => {
          // The UI is the local file; links out (GitHub, docs) open in the browser.
          if (isOwnPage(req.url) || req.url === "about:blank") return true;
          if (isOpenableLink(req.url)) void Linking.openURL(req.url).catch(() => {});
          return false;
        }}
        // Only in development builds: a release build's page holds pairing secrets.
        webviewDebuggingEnabled={__DEV__}
      />
      {scan ? (
        <View style={{ position: "absolute", inset: 0 }}>
          <ScanScreen
            onCode={(text) => {
              if (!isPairLink(text)) return false;
              reply(scan.id, true, text);
              setScan(null);
              return true;
            }}
            onCancel={() => {
              reply(scan.id, true, null);
              setScan(null);
            }}
          />
        </View>
      ) : null}
    </View>
  );
}
