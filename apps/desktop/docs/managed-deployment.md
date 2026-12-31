# Managed deployment

Administrators can fix these settings for every user of a Mac or PC. The
app reads them once at launch; a change applies the next time stella desktop
starts.

| Key                              | Type    | Effect                                                                                   |
| -------------------------------- | ------- | ---------------------------------------------------------------------------------------- |
| `DisableUpdates`                 | Boolean | No update checks: background, tray and handoff. The tray says updates are managed.       |
| `DisableActivity`                | Boolean | The activity timeline stays off even when the server enables it for the account.         |
| `DisableActivityDetails`         | Boolean | The activity timeline records app names only: no window titles or documents.             |
| `DisableActivityBrowserTitles`   | Boolean | The activity timeline records browsers by app name only: no tab or window titles.        |
| `DisableActivityAiDrafts`        | Boolean | No stella AI drafts from the activity timeline, whatever the user and the server allow.  |
| `DisableClipboard`               | Boolean | No clipboard history: nothing is recorded, and no shortcut, tray item or link opens it.  |
| `DisableDictation`               | Boolean | No dictation and no recording transcription: no key or shortcut listens for it.          |
| `DisableDictationCloud`          | Boolean | Dictation and recording transcription run on this computer only: no audio leaves it.     |
| `DisableDictationLearnFromEdits` | Boolean | Dictation never reads the field it typed into to learn from the user's edits.            |
| `DisableLocalMcp`                | Boolean | The local MCP server answers no tool call, and Settings cannot turn it on.               |
| `ServerWebOrigin`                | String  | With `ServerApiURL`: the self-hosted server trusted without the approval prompt.         |
| `ServerApiURL`                   | String  | With `ServerWebOrigin`: that server's API. "Connect to stella web" links to this server. |

Every switch only turns something off. No key turns a feature on or makes a
choice for the user: whether the activity timeline records at all, whether
it records window titles and documents, and which browsers record tab titles,
stays the user's choice wherever the organization has not turned it off.

`DisableUpdates` leaves deployment to the organization. The server supports a
desktop build until a newer one has been published for 30 days and then refuses
it (see "Desktop Support" in `docs/releases.md`), and a refused desktop cannot
update itself under this setting: deploy each new build within that time.

Both server keys must be set, as exact HTTPS origins without a path; a
server named by only one of them, or by an invalid URL, is ignored. The
managed server is trusted alongside the hosted service rather than in place
of it.

`DisableActivity` stops recording and closes the activity window, like any
other closed feature gate. Data already recorded stays on the device until
retention removes it.

`DisableActivityDetails` keeps window titles and documents out of new
activity, whatever the user chose; setup skips the details question, and
Settings say the organization turned details off. Titles recorded before are
not shown. The user's own choice is kept and applies again once the key is
removed.

`DisableActivityBrowserTitles` keeps every browser to its app name in new
activity, whatever the user chose for each browser, while other apps keep
the details choice. The Activity window does not ask about browsers, a
browser cannot be set to record titles, and Settings say the organization
turned browser titles off. Turning a browser's titles off stays possible.
Titles recorded before are not shown. The user's choices are kept and apply
again once the key is removed.

`DisableActivityAiDrafts` keeps every stella AI draft on the device: no draft
request leaves it, and consent cannot be granted. Settings say the
organization turned drafts off; setup and Settings offer only withdrawing
consent given before.

`DisableDictation` keeps dictation off even when the server enables it for
the account: the hold key, the retype and fix shortcuts are not registered,
recordings cannot be transcribed, and first-run setup skips the dictation
steps. The tray and Settings say the organization turned dictation off. The
user's own choices are kept and apply again once the key is removed.

`DisableDictationCloud` keeps every dictation and recording transcription on
the computer: stella AI cannot be chosen, a stored choice of it gives way to
this computer, and a failed transcription never falls back to stella AI.
Settings, setup and the Transcribe window say the organization keeps
transcription on this computer. This also rules out every model whose
provider keeps the audio, which are stella AI models. AI cleanup sends only
the transcribed text, never the audio, and stays the user's choice.
`DisableDictation` implies `DisableDictationCloud`.

Learning from edits is off until the user turns it on in setup or Settings.
While it is on, the field a dictation was just typed into is read again
through Accessibility (macOS) or UI Automation (Windows) for at most 30
seconds and only while it keeps focus: never a password field, a stella
window or a field longer than 8,192 characters. The text read stays in
memory until then and is never logged or sent; only the corrected words are
kept, as learned fixes. `DisableDictationLearnFromEdits` keeps it off:
Settings say the organization turned it off, setup does not offer it, and the
user's choice applies again once the key is removed. `DisableDictation`
implies it.

`DisableClipboard` keeps clipboard history from starting. The history watcher
does not read the clipboard. The global shortcut is not registered, the tray
has no Clipboard item, and first-run setup skips shortcut practice. Settings say the
organization turned it off. Clips recorded before stay encrypted on the device
and are not shown. When dictation is enabled, it can still temporarily use
the system clipboard for [insertion](../README.md#dictation-and-the-clipboard).
The backup stays in memory and no history entry is saved.

`DisableLocalMcp` keeps the local MCP server closed: every tool call is
refused as blocked by policy, whatever the user turned on, and Settings say
the organization turned it off. The server reads this key on every call, so
it applies without restarting the app. `DisableActivity` and
`DisableDictation` also close the Activity and Transcribe tools, and
`DisableActivityDetails` and `DisableActivityBrowserTitles` hold back the
same titles the Activity window would.

Copy diagnostics reports which of these settings apply, without naming the
server.

## macOS

Preference domain: `legal.stella.desktop`. Values count only when a
configuration profile forces them or they are in the machine-wide
`legal.stella.desktop.plist`, the one in the `Library/Preferences` folder at
the root of the startup disk. Values in a user's own `~/Library/Preferences`
are ignored, so a process running as the user cannot grant itself what only
an administrator may.

Configuration profile payload, deployed through MDM. Without MDM, wrap it in
a `.mobileconfig` and install that on the Mac by hand in System Settings ›
General › Device Management; its values are forced in the same way.

```xml
<dict>
  <key>PayloadType</key>
  <string>legal.stella.desktop</string>
  <key>PayloadIdentifier</key>
  <string>com.example.firm.stella-desktop</string>
  <key>PayloadUUID</key>
  <string>REPLACE-WITH-A-UUID</string>
  <key>PayloadVersion</key>
  <integer>1</integer>
  <key>DisableUpdates</key>
  <true/>
  <key>DisableActivity</key>
  <true/>
  <key>DisableActivityDetails</key>
  <true/>
  <key>DisableActivityBrowserTitles</key>
  <true/>
  <key>DisableActivityAiDrafts</key>
  <true/>
  <key>DisableClipboard</key>
  <true/>
  <key>DisableDictation</key>
  <true/>
  <key>DisableDictationCloud</key>
  <true/>
  <key>DisableDictationLearnFromEdits</key>
  <true/>
  <key>DisableLocalMcp</key>
  <true/>
  <key>ServerWebOrigin</key>
  <string>https://stella.firm.example</string>
  <key>ServerApiURL</key>
  <string>https://api.stella.firm.example</string>
</dict>
```

Booleans must be plist booleans (`<true/>`, or `-bool true` with
`defaults write`); other types are ignored.

## Windows

Registry key: `Software\Policies\stella\Desktop`. The switches are
read from `HKEY_LOCAL_MACHINE` first, then `HKEY_CURRENT_USER`; the server
keys only from `HKEY_LOCAL_MACHINE`, because they grant trust. Booleans are
`REG_DWORD` (`1` on, `0` off); server values are `REG_SZ`.

```reg
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\stella\Desktop]
"DisableUpdates"=dword:00000001
"DisableActivity"=dword:00000001
"DisableActivityDetails"=dword:00000001
"DisableActivityBrowserTitles"=dword:00000001
"DisableActivityAiDrafts"=dword:00000001
"DisableClipboard"=dword:00000001
"DisableDictation"=dword:00000001
"DisableDictationCloud"=dword:00000001
"DisableDictationLearnFromEdits"=dword:00000001
"DisableLocalMcp"=dword:00000001
"ServerWebOrigin"="https://stella.firm.example"
"ServerApiURL"="https://api.stella.firm.example"
```

## Development builds

Debug builds read `legal.stella.desktop.development` on macOS and
`Software\Policies\stella\Desktop Development` on Windows, so a policy for the
released app never changes a development build.
