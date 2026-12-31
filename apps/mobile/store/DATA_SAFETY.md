# Play Console: Data safety and content rating

What the Android app (`ai.rigcode.mobile`) does with data, checked against the code, and the
answers that follow from it. "Collected" in Play's sense means sent off the phone by the app.
Re-check this file when the app gains a feature that sends something new.

## What leaves the phone, and where it goes

| Data                                                                          | When                                                                                                | Where it goes                                                                                                                                     | Code                                                                 |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Account: Clerk user ID, email address, name, profile picture URL              | Only if the user signs in with Google or GitHub (optional)                                          | Clerk (Rig's sign-in provider), and the user's own computer receives a short-lived sign-in token                                                  | `App.tsx` (ClerkProvider, `useSSO`), `discover.ts`                   |
| Session details Clerk records at sign-in: IP address, device and browser type | Same                                                                                                | Clerk                                                                                                                                             | Clerk SDK                                                            |
| Approximate location, rounded to about 1 km                                   | Only if the user turns on "use this device's location" on the News → Events tab and allows location | The user's own computer, which looks up nearby events on Luma (`api.lu.ma`)                                                                       | `apps/web/src/components/NewsPanel.tsx`, `apps/server/src/events.ts` |
| Crash reports from the app's page (error message and stack, scrubbed)         | Only if the user said yes to crash reports in Rig on their computer                                 | The user's computer, which scrubs them and sends them to `jeetstack.com/api/rig-crash`                                                            | `apps/web/src/lib/crash.ts`, `apps/server/src/crash-reports.ts`      |
| Threads, messages, approvals, pictures the user attaches                      | Whenever the app is used                                                                            | Only the user's own computer: directly on the Wi‑Fi, or through the relay, end-to-end encrypted (the relay can't read it)                         | `apps/web/src/lib/connection.ts`, `apps/relay`                       |
| Microphone audio                                                              | Only while the user holds voice input, after allowing the microphone                                | Android's speech recognizer (the phone's speech service, usually Google's). Rig gets only the text back; Rig never records, stores or sends audio | `App.tsx` (`listen`, expo-speech-recognition)                        |
| Update check (GitHub APK build only, not the Play build)                      | At launch                                                                                           | `github.com` release feed; nothing about the user is sent                                                                                         | `src/updates.ts`                                                     |

Never collected: contacts, files, photos (the camera is only used to read the pairing QR code on
the phone), precise location (the permission is blocked in the manifest), advertising ID, app
usage analytics. The phone app sends no usage count (that's desktop only and opt-out there).

## Data safety form answers

**Does your app collect or share any of the required user data types?** Yes.

**Is all of the user data collected by your app encrypted in transit?** Yes. Clerk and the relay
are HTTPS/WSS; the direct Wi‑Fi connection to the user's own computer is protected by Rig's
app-level end-to-end encryption.

**Do you provide a way for users to request that their data is deleted?** Yes. In the app:
Settings → Account → Delete. On the web: https://rig.jeetstack.com/delete-account

Data types to declare:

| Play data type                        | Collected     | Shared                            | Optional                     | Purposes                              |
| ------------------------------------- | ------------- | --------------------------------- | ---------------------------- | ------------------------------------- |
| Personal info → Email address         | Yes           | No                                | Yes (sign-in is optional)    | App functionality, Account management |
| Personal info → Name                  | Yes           | No                                | Yes                          | Account management                    |
| Personal info → User IDs              | Yes           | No                                | Yes                          | App functionality, Account management |
| Location → Approximate location       | Yes           | Yes (Luma, to find nearby events) | Yes                          | App functionality                     |
| App info and performance → Crash logs | Yes           | No                                | Yes (opt-in on the computer) | Analytics (app stability)             |
| Audio → Voice or sound recordings     | No (see note) | No                                |                              |                                       |

Notes:

- Clerk processes account data on Rig's behalf, so it counts as a service provider, not
  "sharing".
- Messages and threads go only to the user's own computer, end to end encrypted when relayed, and
  the developer never receives them. Play doesn't count end-to-end encrypted data the developer
  can't read, or data sent to the user's own device, as collected. If you prefer to be
  conservative, add Messages → Other in-app messages (collected, not shared, App functionality).
- Voice input uses Android's built-in speech recognizer. Rig doesn't receive or transmit the
  audio, only the resulting text, which becomes a message to the user's own computer.
- Approximate location is sent only on request, isn't stored by the developer, and is processed
  ephemerally on the user's computer; Play still counts it because it leaves the phone.

## Content rating questionnaire (IARC)

- Category: All other app types (utility / productivity).
- Violence, sexual content, profanity, controlled substances, gambling: No.
- Does the app let users interact or exchange content with other users? No. People only reach
  their own computers; there's no chat, profiles or sharing between users.
- Does the app share the user's location with other users? No.
- Does the app allow purchases of digital goods? No.
- Is it a web browser or search engine? No.
- Expected rating: Everyone / PEGI 3.

## Other App content declarations

- Ads: No ads.
- Target audience: 18 and over (a developer tool). Not designed for children.
- News app: No (the News page is a feature, not the app's purpose).
- Government app, financial features, health: No.
- Data deletion URL: https://rig.jeetstack.com/delete-account
- Privacy policy URL: https://rig.jeetstack.com/privacy
- App access (for review): sign-in is optional, but the app does nothing until it's paired with a
  computer running Rig. Give reviewers instructions, for example a Rig computer reachable through
  the relay and its browser pairing link, or a short video of pairing.
