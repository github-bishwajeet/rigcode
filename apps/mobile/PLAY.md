# Rig on Google Play

Rig for Android ships two ways from the same code: the APK on GitHub releases and the Play build.
Both are `ai.rigcode.mobile`, signed with Rig's release key, with the same `versionCode`, so people
can move from one to the other without losing anything. The only difference is that the Play build
never checks GitHub for a newer APK (Play doesn't allow apps that download their own updates);
Play updates it.

## Build the App Bundle

```sh
cd apps/mobile
bun install --frozen-lockfile
node scripts/build-android.mjs --play   # -> release/Rig-android-<version>.aab
node scripts/build-android.mjs          # -> release/Rig-android-<version>.apk (GitHub)
```

The script signs with Rig's key from the Keychain (or `RIG_ANDROID_KEYSTORE` /
`RIG_ANDROID_KEYSTORE_PASSWORD`), then checks the result: the Play bundle must not contain the
GitHub update feed, the APK must, and both must carry Rig's certificate.

Don't build for Play with EAS (`eas build`): EAS signs with its own key, and Play would reject an
upload key it doesn't know.

## Version numbers

`app.json` is the only source: `expo.version` and `expo.android.versionCode`. The release flow
bumps both (AGENTS.md); `eas.json` uses `"appVersionSource": "local"` so EAS never invents its own.
Play refuses a `versionCode` it has seen before, so upload each release's bundle once, from the
same commit as the GitHub APK.

## First upload (once)

1. Play Console → Create app: name Rig, app, free, accept the declarations.
2. Setup → App integrity → App signing: keep **Play App Signing** on. When asked for the app
   signing key, choose to use your existing key and upload it as an encrypted export with Google's
   PEPK tool (`java -jar pepk.jar --keystore=… --alias=rig --output=… --rsa-aes-encryption
   --encryption-key-path=…`, the console shows the exact command). Then Play signs installs with
   the same key as the GitHub APK and both stay interchangeable. The same key is also your upload
   key. If you'd rather let Google generate a new app signing key, Play installs and GitHub APKs
   can't update each other; don't do that.
3. Testing → Internal testing → Create release → upload `release/Rig-android-<version>.aab`.
   Add yourself as a tester, install from the opt-in link and try pairing, sign-in, voice input
   and the News → Events location button on a real phone.
4. Fill in App content from `store/DATA_SAFETY.md` (privacy policy, ads, app access, content
   rating, target audience, data safety, account deletion URL).
5. Main store listing: text from `store/listing.md`, `store/icon-512.png`,
   `store/feature-graphic.png` and `store/screenshots/*.png`.
6. New personal developer accounts must run a closed test with at least 12 testers for 14 days
   before production access is granted. Then promote the release to Production.

## Updates

The Play build uses Google Play's in-app updates (`modules/rig-play-update`). On launch, and
whenever Rig comes back to the front, it asks Play for a newer version:

- Update priority 4 or 5 (set per release when it's uploaded, `inAppUpdatePriority` in the Play
  API): required. Play's full-screen update runs.
- Anything lower: Play's update prompt, once per version. The download runs in the background and
  Rig offers **Restart** when it's in.

Only installs from Play get these; the GitHub APK keeps checking the release feed.

## Each release

The release workflow builds the bundle next to the APK and keeps it as the run's `android-play`
artifact (not attached to the GitHub release). Upload it as a new release in Play Console (internal track first, then
production). The release notes can be the summary from `docs/releases/<version>.md`.

## What the Play build asks for

Permissions: `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE` (finding the computer on
Wi‑Fi), `CAMERA` (pairing QR code), `RECORD_AUDIO` (voice input), `ACCESS_COARSE_LOCATION`
(nearby events on the News page, only when asked), the install referrer service (from
expo-application) and a not-exported dynamic receiver permission (AndroidX). Precise location,
storage, overlay, biometrics and vibrate are blocked in `app.json`.

Backups and device-to-device transfer are off (`plugins/with-no-backup.js`), so pairing codes
never land in a Google Drive backup or a new phone. Cleartext traffic stays allowed because the
phone reaches the computer by IP address on the Wi‑Fi (see `scripts/build-android.mjs`).
