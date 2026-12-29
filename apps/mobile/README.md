# Mobile

The mobile workspace is an Expo app for iOS, Android, and local web previews.
It uses Expo Router with typed routes and React Compiler enabled.

## Quickstart

> [!NOTE]
> The app runs in its own development client (`stella Dev`), built on your Mac
> the first time and again only when its native code changes. You need Xcode
> with an iOS simulator runtime (Xcode > Settings > Components) and CocoaPods
> (`brew install cocoapods`).

From the repository root:

```sh
bun run agent:up     # the local stack, seeded, in the background
bun run mobile:sim   # the app on an iPhone simulator, against that stack
```

`mobile:sim` reuses a booted iPhone simulator or boots one, builds and
installs the development client when it is missing or stale, starts Metro on a
free port and opens the app with the stack's API as its server. Sign in with
`test@stella.dev`, the seeded owner with matters and documents; the
local sign-in page fills in the emailed code. Ctrl-C stops Metro, and the
simulator too when the run booted it. `bun run agent:down` stops the stack.

Two things can get in the way on a first run:

- Expo's developer menu opens with an introduction sheet that takes the first
  taps. Continue and close it.
- A sign-in sheet left open from an earlier session carries an expired signed
  request, so sending the code fails. Cancel it and start signing in again.

## Builds

`app.config.ts` defines three builds that install side by side, each with its
own name, bundle identifier and sign-in redirect scheme:

| `APP_VARIANT`           | Name           | Identifier                |
| ----------------------- | -------------- | ------------------------- |
| `development` (default) | stella Dev     | `app.stll.mobile.dev`     |
| `preview`               | stella Preview | `app.stll.mobile.preview` |
| `production`            | stella         | `app.stll.mobile`         |

## Development

From the repository root:

```sh
bun --filter @stll/mobile ios
bun --filter @stll/mobile android
bun --filter @stll/mobile web
```

Sign in with the address of a stella server. Plain http is accepted only for a
simulator's or emulator's own host, so a local stack is reached at
`http://localhost:<api port>` (or `http://10.0.2.2:<api port>` from an Android
emulator); a phone needs an https server.

Agents drive the app on a simulator against the local stack with the
`test-mobile` skill (`.ai/local-skills/test-mobile/SKILL.md`), through the
pinned `agent-device` CLI.

Use a native development client for the keyboard and document readers.
Rebuild both clients after native changes. Expo Go lacks these modules.

### Shared device journeys

Run the same Maestro flows on the latest stable Android emulator and an
iPhone simulator. Use English, a signed-in development build connected to
the isolated seeded stack and synthetic fixtures. Use a disposable matter
with a folder, a task and two four-page portrait files. Give both files
selectable text with the word `orchard` exactly once on page two and once
on page four. Use a writable DOCX with no active editing session. The Word
flow starts and ends an edit. Run from `apps/mobile` with the IDs of these
entities and the target device set in the shell.

```sh
maestro --device "$DEVICE" test -e MATTER="$MATTER" -e PDF="$PDF" -e WORD="$WORD" .maestro
```

Record OS, client fingerprint and the first failed step per device. A YAML
parse or a passing JS test does not verify a device journey. Repeat with
network off during download, reconnect and tap Retry. Check that the PDF
stays in Darkline and the Word file stays in Folio. On page two check that
content scrolls behind the floating controls all the way to the bottom
edge. Scroll to the end and check that the final line clears the controls.
Repeat in landscape, at higher zoom and while tracking changes. On both platforms,
also try a malformed file and confirm the screen offers an exit.

### iOS share and relaunch

Use a dedicated English iPhone simulator with Safari onboarding complete,
Maestro installed on the host and a free loopback port (49631 below).
Start the seeded stack and a separate Metro from the repository root.

```sh
bun run agent:up
EXPO_PUBLIC_STELLA_DRAFT_PORT=49631 bun run mobile:sim
```

Sign in to the local stack with the seeded account and leave the global
draft empty. Keep Metro running. In another terminal, use the simulator
UDID and the Metro port printed by `mobile:sim`.

```sh
xcrun simctl list devices booted
bun run --cwd apps/mobile share:journey "$UDID" "$METRO_PORT" 49631
```

The runner restarts the development client, sends a synthetic question,
opens Safari and shares text through **stella Dev → Start**. The local
fixture holds the chat response until Maestro sees the text in the new
composer. After acceptance and storage writes, a second cold launch must
show the same text in a different fresh conversation. The run leaves this
draft in place. Clear it before repeating. Stop the dedicated Metro after
the run to resume normal chat sends.

Review `journey.mp4`, `shared.png`, `restored.png` and `trace.json` in the
printed evidence directory. Expect one send and two bundle loads. This
exercises the native share extension and draft storage with a synthetic
chat response. It does not check model execution or server persistence.

Run the native compatibility and repository checks with:

```sh
bun --filter @stll/mobile doctor
bun --filter @stll/mobile typecheck
bun --filter @stll/mobile lint
bun --filter @stll/mobile build
```

The app intentionally shares the repository's React 19 patch release. React
Native 0.88 supports that range, and using one copy prevents Metro and native
autolinking from seeing duplicate React runtimes. Expo's exact bundled React
pin is therefore excluded from its package-version comparison; all native
module versions remain checked.

Expo Metro requires Babel 7 while the web build uses Babel 8. Both workspaces
declare their required major directly, and the workspace-hygiene check ratchets
that deliberate split while Sherif continues checking every other dependency.

Native `ios/` and `android/` directories are generated by Expo prebuild and
stay uncommitted until a capability requires maintained native source.

## TestFlight

Before a build goes to testers, start the `Mobile share journey` workflow by
hand on `main` and read its result. It signs in on a simulator, shares text
from Safari and relaunches the app. No pull request starts it.

The `Release Mobile iOS` workflow builds `preview` or `production` on a hosted
macOS runner from `main` and uploads it to TestFlight, numbering each build
with its run number and stamping the native fingerprint
(`bun scripts/fingerprint.ts ios`) as the build's runtime version. Signing is
explicit and CI never changes it: the Apple
Distribution certificate (`MOBILE_DISTRIBUTION_CERT_P12`, with its password)
and each variant's App Store profile (`MOBILE_PROFILE_PRODUCTION`,
`MOBILE_PROFILE_PREVIEW`) are created once by hand, and `app.config.ts` signs
the app target with the profile when `APPLE_TEAM_ID` and
`MOBILE_PROFILE_UUID` are set. The upload authenticates with an App Store
Connect API key of its own, with the App Manager role
(`MOBILE_ASC_API_KEY_ID`, `MOBILE_ASC_API_ISSUER_ID`, `MOBILE_ASC_API_KEY_P8`).

Each app extension is a target with its own bundle identifier and profile,
and a release leaves an extension out until its profile secret exists: the
Live Activity widgets (`<id>.widgets`, `MOBILE_WIDGETS_PROFILE_*`), the share
extension (`<id>.share`, `MOBILE_SHARE_PROFILE_*`) and the stella keyboard
(`<id>.keyboard`, `MOBILE_KEYBOARD_PROFILE_*`). The share extension and the
keyboard share the App Group `group.<id>` with the app, so the app's profile
and theirs must grant it.

## stella keyboard

`keyboard-extension/` types without Full Access. Full Access enables
dictation, timer actions and temporary access to selected pins.

With a warm session, the host app records and transcribes through stella.
The keyboard and app exchange requests through the App Group and Darwin
notifications. Settings › Dictation › stella keyboard controls how long
the microphone stays warm.

With a cold session, tapping the microphone reveals **Dictate in stella**.
Only that explicit action opens the app. The keyboard extension never
loads a speech model or requests microphone access.

### Checking native flows

Use a signed iPhone and a current Android phone for keyboard tests.
On Android, enable the stella input method and use a separate host app.
With the stella process stopped, the first Dictate tap must stay in the
field and offer Open stella. Check denied and granted microphone access.
With the signed-in listener connected, dictate, cancel, switch fields and
check insertion and undo. Tap the timer twice while starting. Reopen
Timers and confirm a single new entry after refresh. Sign out and confirm
the keyboard requests a connection without starting a timer.

On both platforms, use Czech QWERTZ and check that `ˇ` appears immediately,
`ˇr` remains two characters and `rˇ`, `Rˇ`, `e´` and `uˇ` give `ř`, `Ř`, `é`
and `ů`. Repeat after moving the cursor and waiting. On Slovak, `uˇ` stays
literal. Hold `ˇ` for `˚` and check `u˚` gives `ů` in both languages.

With a finger on a letter, roll slightly across its edge, then deliberately
slide to the next key. Check that the first gesture keeps the letter and the
second changes it. Drag down out of the accent picker to cancel. Change fields
while holding delete and verify the new field stays intact. Check email
(`@`, `.`), URL (`.`, `/`), numeric and decimal fields in Czech and English.

While dictating, check that Cancel works before the first sound. Verify the
meter follows speech, quiets during a pause and stops when the field closes.
Repeat with Reduce Motion enabled. Interrupt capture before the first audio
buffer, then retry and confirm the next recording inserts only once.

On iPhone, use the following checks. Record the OS, locale, build
and result for each path. Use synthetic text and test documents.

- In light and dark mode, rapidly tap 123, 1, 2, #+=, 123 and ABC. Check
  that each tap highlights the key and enters exactly `12`. Repeat along
  both edges with Shift, letters, a slide and a cancelled long press.
  Check that an earlier release never removes a newer key preview.
- Open emoji on a narrow phone and a wide phone. Check that the first
  and last columns are complete at rest, including after scrolling.
  Tap a category, long-press a hand, search and cancel. Check the selected
  category, the inserted skin tone and that search never types in the host.
- With stella suspended and warming off, tap the microphone in another app.
  Check the keyboard stays visible. Choose **Dictate in stella** and check
  first permission, the waveform, stop, insertion once in the original
  field and undo. Cancel a second recording and switch fields during a
  third. Check for no insertion and a released microphone.
- Repeat with a warm session, then with microphone access denied. Check
  that opening stella requires an explicit action on the cold path.
- Start a timer from another app while stella is suspended. Stay in the
  field until confirmation. Reopen Timers and check that one timer runs,
  and Close works from a direct link. On both platforms pause and resume
  from the keyboard, checking the same matter and elapsed time after refresh.
  With several paused timers and a fresh keyboard, check the shortcut offers
  a choice. Switch running matters on another device and verify that tapping
  a stale pause button leaves both timers unchanged.
- Open a task with no due date. Tap Due once, choose today, reopen, clear
  and reopen. Repeat offline and check that navigation stays accessible.
- Open multi-page PDF and Word files. Verify a visible first page, scroll
  to page two, search, and retry a failed preview. In Word, select text,
  switch to tracked changes and verify an edit after reopening.

## Over-the-air updates

`preview` and `production` builds check `api.stll.app/v1/mobile/updates/<variant>`
on launch and run a newer JavaScript bundle from the next launch, but only one
built for their native fingerprint and signed by the update signing key. The
`Publish Mobile Update` workflow exports, signs and uploads an update to the
downloads CDN; the API route relays its signed manifest unchanged. A change to
native code needs a new TestFlight build first, which the `Mobile Fingerprint
Check` reports on its pull request.

A simulator's development client is rebuilt only when the fingerprint moved:

```sh
bun scripts/native-client.ts ensure ios <simulator-udid>
bun scripts/native-client.ts check android <emulator-serial>
```

The signing certificate is `certs/mobile-update-signing.pem`; a build without
it ships with updates off. To create the key pair once (the private key goes
to the `MOBILE_UPDATE_SIGNING_KEY` secret and nowhere else):

```sh
bunx expo-updates codesigning:generate \
  --key-output-directory "$TMPDIR/update-keys" \
  --certificate-output-directory "$TMPDIR/update-certs" \
  --certificate-validity-duration-years 10 \
  --certificate-common-name "stella mobile updates"
cp "$TMPDIR/update-certs/certificate.pem" certs/mobile-update-signing.pem
gh secret set MOBILE_UPDATE_SIGNING_KEY < "$TMPDIR/update-keys/private-key.pem"
rm -rf "$TMPDIR/update-keys" "$TMPDIR/update-certs"
```
