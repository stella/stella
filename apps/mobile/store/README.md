# App Store listing

What App Store Connect asks for the stella app, kept beside the code so a
change to the app and to what the store says about it land together.

`ios/metadata/<locale>/` follows the layout App Store tooling uploads
(`name.txt`, `subtitle.txt`, `keywords.txt`, `description.txt`, …).
Limits: name and subtitle 30 characters, keywords 100 bytes, promotional
text 170, description 4000.

## App information

- Category: Business (primary), Productivity (secondary).
- Content rights: the app shows only what the person's own workspace holds.
- Age rating: every questionnaire answer "None" or "No"; unrestricted web
  access "No" (links open the person's own workspace and stll.app only).
- Encryption: exempt (`usesNonExemptEncryption: false` in `app.config.ts`).
- Background mode `audio`: a dictation the person started keeps recording
  while the screen is locked or another app is in front, until they finish
  it or it reaches its limit. Nothing records otherwise.

## App Privacy

Matches the build's privacy manifest (`privacyManifests` in `app.config.ts`).

- Tracking: **No**.
- Data collected, all **linked to the user**, none used for tracking, all
  for **App Functionality** only:
  - Contact Info → Email Address, Name.
  - User Content → Other User Content (messages, tasks, timers, scans),
    Audio Data (voice dictation recorded by the user for transcription).
- Not collected: location, contacts, browsing or search history,
  identifiers for advertising, usage data, diagnostics (the app carries no
  analytics or crash reporting).

## App Review

App Review's sign-in details and notes go into App Store Connect only, never
into this repository. Include a brief note explaining that background audio
is strictly user-initiated during active voice dictation (with an active
Live Activity / recording indicator), and that Settings › Delete account
opens the account's own deletion flow.

## Screenshots

iPhone 6.9" (1320×2868) and iPad 13" (2064×2752), from the simulators
signed in to a sample workspace: the chats, a matter, a scan, tasks, a
running timer on the Lock Screen, and the iPad split view.
