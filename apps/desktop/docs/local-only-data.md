# Local-only data

Some desktop features keep data on the device: clipboard history and the
activity timeline. Activity recording never exports data automatically; its
Copy summary action explicitly publishes the selected summary to the system
clipboard at the user's request, and a suggestion's window titles leave the
device only for a stella AI description the user approved (see
[stella AI descriptions](#stella-ai-descriptions)). They share one set of guardrails. A new
local-only feature follows every rule below and adds one entry to
`tests/local-only-features.ts`, which the guard tests iterate.

Every field Activity stores, where it is kept, whether it leaves the device
and how long it stays is listed in the
[Activity data map](activity-data-map.gen.md), generated from
`src-tauri/src/activity_data_map.rs`. Its test fails when a stored field has
no row there.

## Selected pins

Cloud sync is off by default. Turning it on links this desktop to the
current server, user and organization. The Clips window chooses which local
groups to sync. Only group names, random sync IDs and ordinary copied
plain text are shared. Ungrouped history, source apps, dictation, long
clips, images and formatted content stay local.

The native worker reads the encrypted cloud copy on startup, after changes
and once a minute while enabled. It imports groups as editable local copies
without writing to the system clipboard. An existing local group with the
same name stays separate. The selection and merge base live in the encrypted
clipboard store. Only sealed packets cross the device-authenticated transport.
A conditional write rejects stale changes so the next pass can merge them.
If two desktops edit the same text independently, both versions are kept.
A fingerprint of the outgoing packet lets a desktop recognize an accepted
write after a lost response. Paused accounts retain their own group links.
When the local group list is full or the selected text exceeds the packet
limit, the dialog reports the limit and removals can still be sent.

Turning sync off pauses this desktop. Unchecking or deleting a synced group
removes it from the cloud on the next successful sync. Other desktops keep
their existing local copies and stop syncing that group. A signed-in phone
can read the cloud groups when it opens Pins.

## Checklist

- **Own encryption key.** Each store has its own keychain account
  (`keychain::LocalDataKey`). Data is written as AES-256-GCM envelopes through
  `local_store::EncryptedJsonFile`, atomically and readable by the owner only.
  Bind each file to its purpose with associated data when a store has more
  than one file. A store that only grows between rewrites appends through
  `local_store::EncryptedJsonLog`, which binds each line to its position and
  replaces the file atomically when it is rewritten.
- **Deletion-only on a missing key.** `local_store::resolve_key` never mints a
  key while encrypted data exists without one; the store opens in a
  deletion-only state. Activity distinguishes a definitely missing key from
  a transient keychain failure. Missing-key and corrupt-file erasure require
  separate confirmation of lost pending recovery. Incompatible activity files
  require an app update and are always preserved.
- **Debug builds stay in memory** unless the feature's
  `STELLA_ENABLE_DEBUG_*_PERSISTENCE` variable is set.
- **Retention sweep.** Expired data for the loaded account is deleted on load
  and by an hourly sweep, whether or not the feature is currently enabled.
  Activity preserves days with pending draft batches, unreadable days, and
  incompatible files.
  It never automatically deletes another account's history.
- **Payload-free events.** Changes are announced with `emit(..., ())`; the
  window pulls data through commands that take the feature's `LocalCaller`
  (`local_window.rs`), which checks the window label and the app origin.
- **Single-window capability.** The feature's commands are granted only in
  its own capability file, for its own windows. Activity settings and setup
  are the exceptions: `activity_settings.rs` takes an
  `ActivitySettingsCaller`, which also accepts the Settings window, and its
  read returns settings, deletion state and the names of one day's apps,
  never the timeline. `activity_setup.rs` and `billing_draft_settings.rs`
  take an `ActivitySetupCaller`, which also accepts the setup window; they
  start recording, change details, calls and consent to AI drafts, and
  their read returns only those choices. Neither deletes history. The
  Settings and setup windows are granted those commands only; the day
  timeline, its review and copying stay with `ActivityCaller` and the
  activity window. Clipboard settings follow the same shape:
  `clipboard_settings.rs` takes a `ClipboardSettingsCaller`, which also
  accepts the Settings window; its commands change capture, retention,
  screen recordings, excluded applications and groups, and every answer is
  those settings, never a clip. Clips stay with `ClipboardCaller` and the
  Clips windows.
- **No network imports.** Feature modules and the shared machinery
  (`local_store`, `local_window`, `foreground_app`, `idle_time`,
  `feature_gate`) contain no HTTP client or socket code.
- **Nothing recorded rides along in telemetry.** The native side drops error
  details from local-only windows. A feature marked `fixedCodes` (the activity
  timeline) reports fixed error codes only: no app identifiers or names, no
  timestamps, durations, window titles, documents, paths or summaries, and its native modules never import
  telemetry. Local log lines carry error kinds, not recorded data.
- **Bundled pages only.** Windows are built through `app_window::builder`,
  which refuses navigation off the app origin; the CSP allows no remote
  sources.
- **The server flag only gates existence.** `feature_access` fetches the
  decision with the account key and writes it to `feature_gate`; it never
  reads feature data, and features never call it. No response field can
  cause data to be read, exported or uploaded: a decision only starts or
  stops the feature. Any failure turns the feature off; turning it off stops
  it and closes its window but leaves stored data to retention.

## Guards

- `tests/local-only-network-boundary.test.ts`: no network code in feature
  modules or shared machinery; the gate fetch never references feature data;
  `fixedCodes` features send no error details and import no telemetry.
- `tests/local-only-window-boundary.test.ts`: commands granted only to the
  feature's windows, every granted command belongs to a feature's owner
  module, every command takes the caller proof, every caller type is listed,
  and the Settings window holds no timeline or clipboard history command.
- `tests/window-capabilities.test.ts`: each window's capability grants every
  command its page's imports reach, and every window, capability and file that
  names a command belongs together.
- `src-tauri/src/window_permissions.rs`: Tauri's own permission check admits a
  command from the windows granted it and refuses it from the others.

## Local MCP server (opt-in)

When a member explicitly enables sharing in Desktop Settings (`AI › Developer access › Local MCP server`), the `stella-desktop mcp` headless `stdio` mode gives configured local MCP clients read-only access to the active linked account's retained Activity timeline and/or Transcribe history.

- **Off by default, stored in Keychain.** Both toggles start disabled and are stored together with a random per-account `STELLA_LOCAL_MCP_TOKEN` directly in the OS Keychain (`local-mcp:consent:v1:<namespace>`), preventing on-disk ciphertext rollback. Turning both toggles off or disconnecting the account deletes the Keychain entry and revokes the token.
- **Token and live-account verification.** Every tool call checks `STELLA_LOCAL_MCP_TOKEN` in constant time, verifies that the linked account credential is still live (`is_live_expiry`), and enforces managed policy (`DisableLocalMcp`, `DisableActivity`, `DisableActivityDetails`, `DisableActivityBrowserTitles`, `DisableDictation`).
- **Privacy, retention, and downstream disclosure.** Activity queries apply `ActivitySettings` (retention window, `capture_details`, excluded apps, app-name-only apps, browser allowlist, and scoped exclusions), scrub segments, strip full local document paths to basenames, and omit client names. A day is returned as work sessions with the matter suggested for each (one the member assigned, or the matter a document was opened from) and whether an entry the desktop review created holds it; `local-mcp.md` walks through turning that into time entries with stella's hosted MCP. Transcribe queries fail closed on unreadable retention settings. Connected local AI clients may forward returned data to external AI providers; Settings warns the user before enabling.

## Calls

While recording, the activity sampler also asks the system which apps capture
microphone input: CoreAudio's per-process objects on macOS 14 and later, the
microphone consent store on Windows. Only a catalog of call apps and browsers
counts (`activity_calls.rs`); a browser must hold the microphone for about
fifteen seconds. Call time is recorded as a call segment for that app, whatever
is in front and however long the user only listens, and it ends at the last
sample that saw the call. Audio is never read. Excluded apps stay unrecorded,
window titles follow the same detail opt-ins, and the user can turn call
detection off in Activity settings.

## Activity account ownership

Activity days, settings and welcome consent belong to the linked account.
The store directory and encryption keychain account use a SHA-256 digest of
length-delimited organization id and user id; changing API origin does not
change ownership. Disconnecting closes
the gate and window, supersedes pending requests, flushes only the active
prefix, and unloads all readable account state. Relinking another account
starts with that account's own consent and history. Previous accounts' encrypted
files remain available when those accounts relink.

The loaded account uses its configured retention after reading each day's
pending draft state. Pending days remain available for recovery beyond that
window; unreadable day files are preserved. Other namespaces remain untouched
until explicit deletion: the activity settings show only their aggregate
day count and a Delete action with confirmation. It never shows their dates,
identity or content. Counting needs no key or decryption. Deletion reads each
inactive account's existing key and refuses the operation if a draft batch
remains unresolved or the keychain lookup fails, before removing any files.
Inactive history with missing keys or unreadable files requires a separate
confirmation that pending recovery may be lost; drafts may already exist.
The operation rechecks keys and readable pending batches before deletion, removes
missing-key account roots, and preserves the current account. Current-account
unreadable recovery removes only files that remain unreadable after a live recheck,
preserving readable history and pending batches. A transient read error never
authorizes erasure. When time billing is unavailable, a stored batch can be
discarded locally after confirming the same possible loss of draft recovery.
Unsupported envelope versions and successfully decrypted payloads that this build
cannot parse are incompatible: erasure and retention preserve them,
and the UI asks the user to update the app.
Version metadata is checked before envelope decoding and before missing-key
erasure. Settings and day-file rewrites preserve unknown optional payload fields.
Namespace identity changed before
release, so there is no migration or read of old unnamespaced stores.

An app exclusion asks whether to keep or delete its past segments. Both choices
prevent future sampling of the app. Day partitions are pinned when a segment
opens; a time-zone change closes that partition before opening another. Idle
prefixes are trimmed to the last input before stopping or persisting. Sampling
gaps and flush cadence use a monotonic clock; backward wall-clock corrections
suspend new intervals until they no longer overlap prior observations.

## Opt-in activity details

Recording starts with application names only. A separate, unchecked choice
allows window titles and open documents; switching it off immediately stops
new detail capture while existing details follow the account's retention and
explicit deletion. Per-app “Record app name only” keeps time attribution
without capturing that application's details. Excluding an app with deletion
also removes every stored title and document for that app.

On macOS, enabling details explicitly requests Accessibility permission.
Without permission the sampler records app names and the activity window
provides a quiet link to the Accessibility settings. Focused-window reads use
bounded AX messaging timeouts outside the manager lock. Documents must be
local file URLs, converted to paths. Windows reads bounded foreground captions
from other processes; it records no document paths. Window identity is checked
again after capture. Details strip controls and stop at 512 UTF-8 bytes on a
character boundary; old day files without details remain readable.

Browser captions cannot reliably prove a window is public: Chromium may omit
incognito markers. Safari, Chrome, Edge, Firefox, Brave and Arc therefore default to
application-only attribution. Each browser has a separate title opt-in with
this warning: private windows may be recorded too, so pause recording or exclude
the browser while browsing privately. Known private markers suppress details
before truncation even after browser consent. Browser URLs are never captured.

Titles and document filenames appear only in the activity window, never full
local paths. The window is a day calendar: an Activity column shows the
recorded segments, runs of very short ones merged into one block that lists
their apps, and a Time entries column shows created drafts and suggestions.
A suggestion groups segments per matter using a manual assignment, an open
Stella edit session, or a unique matter reference or name in the recorded
details; a range selected in the Activity column becomes a suggestion for that
range. Recorded time not yet drafted counts toward its suggestion's duration,
rounded up to the next six minutes. Rejecting a suggestion leaves it out of
that day's view only. Explicit Copy summary may include document filenames.
Draft narratives are prefilled locally from recorded document names, opted-in
window titles, or app names; the user can edit them, and they are sent only
after confirmation.
Titles, paths and documents never enter telemetry, logs or error reports.
Platform wrappers are listed with the feature's native modules so the same
network and fixed-code guards cover them.

The gated tray shows recording status and today's active hours. While recording,
its optional Now label uses a document filename or app name, never a window
title or full path. App-name-only preferences, browsers without title consent
and detected private windows suppress that label. Pause and Resume update the
same account-owned recording state. A local icon dot appears only while
recording; activity events and a thirty-second refresh keep the menu current.
Tray source is covered by the local-only network and fixed-code guards.

## stella AI drafts

A suggestion leaves the device for a stella AI draft only after the user has
consented on the server, from a card's prompt or setup's Activity step;
consent is asked once and withdrawn in the Settings window's Activity tab. Without consent, or where the
firm has drafting off, the card keeps its local template and sends nothing.
With consent, a card is drafted only when the user asks on it, never as it
opens or as the review moves on. Before the first draft the card lists the
app names, document names, window titles and site domains the draft sends;
text the user typed meanwhile wins over the draft, and the draft never blocks
accepting the template.

A drafting request carries one entry: its matter, date, time zone, duration
rounded to six minutes and app names, plus the document names and window
titles its card shows, and those only while titles are recorded. Each name is
cut to the API contract's length and their number bounded.
`billing_draft_commands` takes the activity caller proof and the same
linked-account binding as draft creation; `billing_draft_settings` reads,
grants and withdraws consent from the activity window, Settings or setup and answers
with the linked account it belongs to, so a window never applies an answer for
another account. `billing_draft_submit` sends only those fields and the
server's settings changes, refuses unknown fields, and reads back the draft and
the user's own earlier entries it followed. A withdrawal applies in the window
at once and is sent again until the server confirms it. Drafts, titles and
earlier entries are never logged.

## Calendar events in the day review

Calendar events are off until the user turns on "Show calendar events in
the day review" in the Settings window's Activity tab. While it is on, the
activity window asks `calendar_day_events` for the day it shows, once per day
it opens; nothing is read in the background and nothing read is written to the
day file. `calendar_read` sends only that date and the time zone to the stella
server, which reads the member's own Microsoft 365 calendar through the
connection the member made in stella and returns each event's title, start,
end, all-day flag and the member's own answer. The server drops events marked
anything but normal (private, personal, confidential), declined and cancelled
ones, and never reads attendees, organizer, location or body. The window draws
events beside recorded time and counts none of them; where a recorded call
overlaps an event, the call is the record and the event only names it.

## Confirmed draft time entries

The activity window can create a draft time entry only after the user accepts
one suggestion with a matter, date worked, time zone, duration, narrative, and
billable choice; each acceptance is its own confirmed batch of one. The
narrative is prefilled locally from recorded document names, window titles
(only when opted in), or app names. It remains editable and is sent only on
confirmation. `time_entry_commands` holds the activity caller proof
and linked-account binding; `time_entry_submit` accepts only that account and
the independently confirmed fields. The block's timestamps and returned entry
id stay in the account's encrypted local day file. Neither the network owner
nor a server response can access recorded segments, app names, or summaries.

Matter search sends only the user's picker query. Both features must be enabled
and the server independently checks the linked user's live create permission
and matter access. A successful create with a failed local marker write shows
a fixed warning and keeps the form completed, preventing an immediate retry.

The confirmed batch and its idempotency key are stored before submission.
Ordinary day rewrites and app-history deletion preserve that exact payload.
Day deletion and ordinary all-history deletion wait for pending batches to settle;
only authoritative cancellation or matching creation receipts clear readable batches.
Recovery remains available when the day has no recorded segments. A stored retry
does not block day navigation; only an active submission does. A failed receipt
write retains the same batch key for another retry.

The data-driven guards include the confirmation command owner in the activity
window's capability and caller checks, and forbid the submission network owner
from importing any local-only feature's data, including aliased imports.
