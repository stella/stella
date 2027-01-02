## stella desktop

Tauri 2 companion app that opens Office documents from stella in your local apps and saves edits back, keeps a clipboard history that stays on your device, and provides system-wide dictation and recording transcription (dictation design inspired by [Hex](https://github.com/anomalyco/hex)).

### Dictation and the clipboard

Dictation and retype usually paste each run of text into the focused app.
stella keeps the previous clipboard in memory and restores it after a read,
unless another copy has taken its place. If no read arrives within three
seconds, the text stays available for manual paste. A notice gives the
shortcut. A late read can still restore the earlier copy. Quitting while a
paste is pending restores the earlier copy.

Remote desktops, virtual machines and Windows terminals without a known
paste shortcut receive keystrokes instead. stella also types when it cannot
safely save the clipboard, including copies larger than 32 MiB. Clipboard
history is separate. Its usual settings determine whether the finished
dictation is saved and available for retype.

### Local development

```bash
bun --filter @stll/desktop dev
bun run --cwd apps/desktop dev
bun run dev:desktop
```

On Linux, the desktop and its helper modes disable core dumps (`RLIMIT_CORE = 1`)
at startup. For a local debugging session, launch with
`STELLA_ALLOW_CORE_DUMPS=1` to skip this setting. Other values have no effect.

The desktop bridge allows these origins by default:

- `http://localhost:${STELLA_WEB_PORT:-3000}`
- `http://127.0.0.1:${STELLA_WEB_PORT:-3000}`
- `https://my.stll.app`
- `https://app.stll.app`

The root `bun run dev:desktop` runner sets `STELLA_WEB_PORT`,
`STELLA_DESKTOP_VIEW_PORT`, and `STELLA_DESKTOP_BRIDGE_PORT`
automatically so multiple worktrees can coexist without port clashes.

### Testing

To reuse text, select pin groups in Clips and confirm the snapshot. Open
More → Synced pins on mobile or Clips → Synced pins on another desktop
signed into the same account and organization. Enable keyboard access
separately on mobile. Repeat the selection and confirmation to publish changes.

One search field filters clipboard history locally. The bottom-bar **Search external
registry…** action explicitly starts registry search in the same panel; typing
an identifier never switches automatically. The registry defaults to the saved
primary practice jurisdiction, or a unique matching domestic registry; ambiguous
configurations require a choice. Registry-mode typing searches after 300 ms,
without Enter. Clearing returns to local clips and cancels queued requests.
**All clips** returns without discarding the query. Up focuses clipboard or registry
cards; Down returns to the search field. Tab reaches the external-search action
(Option+Tab on macOS when full keyboard navigation is off). Input-method
composition completes before any request is sent. Sign-in preserves the query.

Use the lowest layer that reaches the failure; browser mocks do not prove
native behavior.

| Layer               | Command                                   | Covers                                                                                                                   |
| ------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Logic and contracts | `bun --filter @stll/desktop test`         | State transitions, serialization, capability boundaries                                                                  |
| Renderer            | `bun --filter @stll/desktop test:browser` | Real UI in Chromium and WebKit, keyboard, pointer, menus, layout; native IPC is faked                                    |
| Native Rust         | `cargo test --workspace` in `src-tauri`   | The app's own code and its crates. CI runs them on macOS and on Windows; tests for one system's own code run only there. |
| Native macOS        | `bun --filter @stll/desktop test:native`  | Real AppKit/WKWebView panel lifecycle                                                                                    |
| Built app (Windows) | `desktop-journey.yml`, nightly            | The release build with the real clipboard, shortcut, storage and windows                                                 |

Install renderer runtimes from `apps/desktop` with
`bunx playwright install chromium webkit`. For focused runs, append a spec
name and `--project=webkit` to `test:browser`. The runner owns port 4177 and
fails if occupied. Failed tests retain screenshots and traces in
`apps/desktop/test-results`; CI uploads these synthetic-data artifacts for
seven days. Open a trace with `bunx playwright show-trace <trace.zip>`.

The harness-free `panel_lifecycle` executable keeps AppKit on the process main
thread and never shows UI. Registry search no longer creates a second native
window; its renderer behavior and clipboard-only command permissions are tested
at their respective boundaries.

CI runs renderer tests, and the native window lifecycle test on macOS, the only
system it is written for. Neither browser WebKit nor the native lifecycle
fixture proves OS-wide hotkeys, Finder paste, runtime IPC authorization, or
live account-backed search; those require separate integration coverage.

The built-app journey changes the clipboard, and starts and ends the app, so
run it only on a computer without a person's data:
`STELLA_DESKTOP_EXECUTABLE=<stella-desktop.exe> bun --filter @stll/desktop journey:app`.
It begins with the first setup. Before another run on the same computer, delete
the `legal.stella.desktop` folders under `%APPDATA%` and `%LOCALAPPDATA%`.
It needs no hook in the app: Microsoft's web view opens its debugging port when
the starting process asks. For an administrator it reads only the machine's
policy, which `desktop-journey.yml` sets.

For new interaction regressions, assert observable focus/output and reject
unexpected IPC/network activity for the entire test. Pair native-window fixes
with native coverage; verify the guard fails when the fix is reverted. Keep
automation hooks in test executables, never in ordinary debug or release
builds that can access real clipboard data.

### Disk image builder

`dmg/requirements.in` pins dmgbuild. The release workflow installs the
hash-locked `dmg/requirements.txt`. After changing the pin, run this from the
repository root with the uv version in `tools/python/requirements.txt`, and
commit both files:

```bash
uv pip compile apps/desktop/dmg/requirements.in --universal --generate-hashes --no-annotate -o apps/desktop/dmg/requirements.txt
```

The command keeps the other pins; add `--upgrade` to move them too. Dependabot
proposes updates weekly, and `autofix.yml` runs the same command on its pull
requests. `bun test scripts/dmg-requirements.test.ts` fails when the two files
disagree.

### Configuration

Packaged builds should set these environment variables before building:

- `STELLA_DESKTOP_RELEASE_BASE_URL`
  - Base URL hosting Tauri release metadata and update artifacts (the
    channel-rooted directory containing `latest.json`)
  - Required to enable update checks in packaged builds

Clipboard keyboard model:

- Type anywhere to search; the search field takes the keystroke.
- ← / → move the highlighted result, also from the search field at its text edges;
  ↓ from a card focuses the field and ↑ from the field returns to the highlighted card.
  The footer controls are reached with Tab.
- The source switcher beside the field (Tab reaches it) moves between clipboard
  history and external registries: ↑ / ↓ while focused, or click to toggle.
  Saved groups remain filters in the group rail.
- Enter copies the highlighted result; Esc closes an open overlay, then the window.

Runtime bridge configuration:

- Signed release builds can trust a self-hosted Stella instance at runtime:
  open **Settings → Account → Desktop** in the web app and approve the
  self-host connection prompt in stella desktop. This is the normal path for
  one-click hosted deployments.

- `STELLA_DESKTOP_ALLOWED_ORIGINS`
  - Comma-separated exact web origins allowed to request desktop connection status
  - Read at runtime; appended to the built-in defaults (loopback + hosted SPA)
  - Use this for selfhost or staging origins
- `STELLA_DESKTOP_ALLOWED_API_BASE_URLS`
  - Comma-separated exact API base URLs allowed for desktop-edit deep links
  - Read at runtime; appended to the built-in hosted API default
  - Use HTTPS URLs for selfhost or staging APIs
- `STELLA_DESKTOP_BRIDGE_PORT`
  - Optional override for the localhost bridge port during development
- `STELLA_DESKTOP_VIEW_PORT`
  - Optional override for the desktop Vite dev server during development

Example:

```bash
export STELLA_DESKTOP_RELEASE_BASE_URL="https://downloads.stll.app/desktop/prod"
bun run --cwd apps/desktop build
```

Organizations can turn off in-app updates and the activity timeline, and
pre-approve their self-hosted server, through a configuration profile or
Group Policy: see [Managed deployment](docs/managed-deployment.md).

### Notes

- The bridge runs on `127.0.0.1:45901` and serves status reads with a native connection proof
- The desktop view runs on `127.0.0.1:5177`
- Exact origins are required; wildcards are intentionally unsupported
- Local development does not need extra bridge configuration unless the web app is served from a non-default origin
