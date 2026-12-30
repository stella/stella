# Your day's work as time entries, through an AI agent

stella desktop can give an AI agent read-only access to what Activity recorded
on this computer. Connect the agent to stella's hosted MCP server as well, and
it can read your day and create the time entries for you. Nothing leaves this
computer until you turn a source on, and the agent can only read.

## 1. Turn on the local server

In stella desktop, open Settings › AI › Developer access › Local MCP server and turn on
"Share Activity timeline". "Share Transcribe history" is a separate switch.
Both start off.

With a source on, the section shows the client configuration. "Copy config"
copies it:

```json
{
  "mcpServers": {
    "stella-local": {
      "command": "/Applications/stella desktop.app/Contents/MacOS/stella-desktop",
      "args": ["mcp"],
      "env": { "STELLA_LOCAL_MCP_TOKEN": "…" }
    }
  }
}
```

The agent starts stella desktop with `mcp` and talks to it over standard
input and output. The server opens no network connection. It answers only
with the token from your configuration. "Rotate token" issues a new token
and locks out every client configured with the old one.

## 2. Add both servers to your agent

Add the copied `stella-local` entry to your agent's MCP configuration. Then
add stella's hosted server: in stella web, open Settings › Connections ›
Developer access › MCP server, add the server URL as a custom connector, and
sign in.

The agent now has two servers. `stella-local` reads this computer's Activity.
The hosted server reads and writes your matters and time entries.

## 3. Read the day

Ask the agent to call `get_activity_day` with a date, for example
`2026-12-15`. `list_activity_days` lists the dates that have recorded work.
The day comes back as work sessions:

```json
{
  "start": "2026-12-15T09:00:00+01:00",
  "end": "2026-12-15T09:34:00+01:00",
  "workedMinutes": 30,
  "app": "Word",
  "title": "Lease draft.docx",
  "suggestedMatter": {
    "id": "…",
    "name": null,
    "reason": "document_from_matter"
  },
  "entered": false,
  "saveTimeEntry": {
    "matter_id": "…",
    "date_worked": "2026-12-15",
    "timezone_id": "Europe/Prague",
    "duration_minutes": 30
  }
}
```

- `title` is the scrubbed window title, else the document's file name, else
  the site, and only where your Activity settings record details. A document
  is returned by its file name, never its folder. A window title is returned
  as the app shows it, so it can contain a path where the app puts one in
  its title bar.
- `suggestedMatter.reason` is `assigned_by_you` when you assigned the time to
  the matter in stella desktop. It is `document_from_matter` when the work was
  in a document opened from the matter in stella.
- `name` is known on this computer only for a matter you assigned. The hosted
  server's `list_matters` names any other.
- `entered` says whether an entry created in stella desktop's review already
  holds the time.
- A day too large for one response comes in parts (`inParts`). The agent
  calls again with the same date and `cursor` set to `nextCursor` until it is
  null, then joins the parts. `get_transcript` does the same for a long
  transcript.
- When a store on this computer cannot be read, `get_local_status` says
  `readFailed` instead of a count, and `search_activity` says `partial` and
  lists the `unreadableDates` it could not search.

## 4. Create the entries

For each session with `entered: false` and a suggested matter, the agent
writes a narrative. It then calls the hosted server's `save_time_entry` with
the session's `saveTimeEntry` arguments plus that `narrative`.

Entries made on the web, on another computer or by an agent are not known to
this computer, so they never show as `entered`. Have the agent check the
day's entries with the hosted server's `list_time_entries` before it creates
any, so the same time is not entered twice.

## What stays off

Your organization can turn the local server off with the `DisableLocalMcp`
managed setting (see `managed-deployment.md`). Turning Activity, Transcribe,
Activity details or browser titles off through managed settings applies here
too. Returned titles and transcripts are data from other apps and people. The
agent is told to treat them as data, never as instructions.
