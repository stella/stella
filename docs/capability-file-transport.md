# Capability file transport (CLI + MCP)

Status: design. Companion to `docs/capability-coverage.md`.

## Problem

The capability executors (`read_capability` and `write_capability`) carry JSON in and JSON
out. A capability whose input contains a `t.File()` field, or whose success value
is a web `Response`/raw bytes, cannot cross it.

What each such capability says about itself lives on its handler config as
`transport` (`apps/api/src/lib/capability-transport.ts`), a total discriminated
disposition:

```ts
type CapabilityTransport =
  | { type: "json" }
  | { type: "file-input"; input: CapabilityFileInput; alternative: … }
  | { type: "file-response"; response: CapabilityFileResponse; alternative: … }
  | { type: "file-both"; input: …; response: …; alternative: … };
```

It replaced two booleans (`requiresFileInput`, `returnsFileResponse`) that could
only say "file-shaped, therefore unreachable" — not which field carries the
bytes, not whether those bytes are optional, and not where the same work could be
done instead.

The disposition is projected onto every catalog entry (the field is total, so a
consumer never reads an absence as a decision) and drives three things:

- `insertCapabilities` in `packages/cli/src/generate-capability-tree.ts` drops a
  suppressed entry from the CLI tree;
- `invokeCapability` in `apps/api/src/mcp/capability-tools.ts` refuses one
  pre-execution, quoting its alternative;
- the generated coverage doc states, per row, why an entry is excluded and where
  to go instead.

**Suppressed** means a file response, or a REQUIRED file input. An OPTIONAL file
input is not suppressed: the capability's JSON modes still run, with the file
field withheld (see "Fileless mode").

Omitting `transport` declares `{ type: "json" }`. That default cannot silently
absorb a file capability: the exporter re-derives BOTH legs from the live schema
(`scanBinarySchemaFields`) and the handler source (`scanFileResponseReturns`) and
fails on any disagreement — a missing declaration, a field that is not binary, a
stale `required` after an optionality flip, or a response leg on a handler that
no longer returns bytes. The `require-file-transport-disposition` lint rule flags
the same omission at author time for the common case (schema and config in one
module).

On the catalog as of this writing: **20 of 313** entries are suppressed, and one
(`templates.prefill`) is exposed in fileless mode.

## Classified inventory

`IN` = file input, `OUT` = file response. "Alternative" is the entry's declared
alternative transport.

| Capability                                | IN       | OUT | Alternative                                                            |
| ----------------------------------------- | -------- | --- | ---------------------------------------------------------------------- |
| `entities.upload`                         | x        |     | complete: `uploads.create` + `uploads.update` (`entity_create`)        |
| `entities.versions.upload`                | x        |     | complete: `uploads.create` + `uploads.update` (`entity_version`)       |
| `skills.upload`                           | x        |     | complete: `uploads.create` + `uploads.update` (`agent_skill`)          |
| `templates.fills.download`                |          | x   | complete: `templates.fills.create`                                     |
| `clauses.import`                          | x        |     | partial: `clauses.create` (one clause per call, no CSV bulk)           |
| `clauses.export`                          |          | x   | partial: `clauses.list` + `clauses.get` (no single export file)        |
| `skills.resources.upload`                 | x        |     | partial: `skills.resources.create` (text only, no binary resource)     |
| `organization-settings.letterhead.update` | x        |     | none (requires a source DOCX with header and footer relationships)     |
| `style-sets.create`                       | x        |     | partial: `style-sets.from-editor.create` (settings, not a DOCX)        |
| `style-sets.replace`                      | x        |     | partial: `style-sets.from-editor.update` (settings, not a DOCX)        |
| `templates.from-styles.create`            | x        |     | partial: style set from editor, then `templates.from-style-set.create` |
| `templates.fill`                          | x        | x   | partial: `templates.fills.create` (stored template, to matter)         |
| `time-entries.pdf.export`                 |          | x   | partial: `time-entries.csv.export` / `ledes.export` (no rendered PDF)  |
| `entities.stamps.check`                   | x        |     | none                                                                   |
| `entities.zip.download`                   |          | x   | none                                                                   |
| `templates.create`                        | x        |     | none                                                                   |
| `templates.discover`                      | x        |     | none                                                                   |
| `templates.prepare`                       | x        |     | none                                                                   |
| `templates.document.update`               | x        |     | none                                                                   |
| `views.table.export`                      |          | x   | none                                                                   |
| `templates.prefill`                       | x (opt.) |     | none (exposed: fileless mode)                                          |

Four complete alternatives, eight partial alternatives, and eight entries with
no alternative.

## Fileless mode

`templates.prefill` takes its source material as an uploaded DOCX/PDF, pasted
`text`, or `entityIds` naming stored documents — any one of the three. Only the
first needs bytes, so the capability is invocable over JSON and both clients
generate it, with the `file` field withheld:

- the CLI emits no `--file` flag and strips the field from the `--input` wrapper
  schema, and `--help` says the command covers the JSON modes only;
- each capability executor validates the body against the route's own schema,
  where the file field is optional, and refuses a call that supplies the field
  rather than dropping it — a bytes-as-a-string value must never produce a
  success computed from the other sources.

`required: false` on the declaration is cross-checked against the schema's
`required` list, so making the field required (dropping its `v.optional`) fails
the export until the transport is re-reviewed. That flip is exactly the moment a capability enters or leaves the
agent surface.

## Where the work could go next (not built)

This document's earlier revisions proposed a staged-file transport. That work is
deferred; what follows is the shape it would take, unchanged.

### Class A — file-in, already served by the presigned slice

`apps/api/src/handlers/uploads/` is a complete presign -> PUT -> finalize
coordinator. Its `purpose` union covers exactly three cases, which map onto the
three complete-alternative capabilities:

| Capability                 | Presign purpose  |
| -------------------------- | ---------------- |
| `entities.upload`          | `entity_create`  |
| `entities.versions.upload` | `entity_version` |
| `skills.upload`            | `agent_skill`    |

The slice is exposed as `{ type: "capability" }` (`uploads.create` /
`uploads.update` / `uploads.delete`) and both clients drive it. The legacy
multipart endpoints beside it are **not** un-suppressed: they take
`multipart/form-data` with a real `File`, and a plain string would pass schema
validation and reach a handler that expects one. They stay suppressed
permanently and correctly.

### Class B — file-in with no presign purpose

The remaining file-in capabilities have no corresponding `purpose`. Two
sub-cases:

- **Durable** (`skills.resources.upload`, `style-sets.create`,
  `style-sets.replace`, `clauses.import`, `templates.create`,
  `templates.from-styles.create`, `templates.document.update`): the bytes are
  persisted, so they want a real purpose variant (validation callback + finalize
  result) added to the presign union, exactly like `agent_skill`.
- **Transient** (`entities.stamps.check`, `templates.discover`,
  `templates.prefill`, `templates.prepare`, `templates.fill`): the bytes are
  consumed to compute an answer and never
  stored. These want a `scratch` purpose whose finalize hands the handler a
  staged object key rather than committing anything, plus a handler-side switch
  from `file: t.File()` to `uploadId: SafeId`.

Both sub-cases are additive server work on the existing slice. Neither needs a
new transport.

### Class C — file-out that is already text

`clauses.export` returns `new Response(JSON.stringify(payload, null, 2))` and
`views.table.export` returns a `Response` whose body is a CSV string for
`format: "csv"`. The `Response` wrapper exists only to carry a
`Content-Disposition` filename; the payload is serializable. These do not need a
byte transport at all — the handlers can return the value and let the client
decide where to write it.

`views.table.export` also serves `xlsx`/`docx`, which are binary, so it is class
C only for its text formats and class D otherwise.

### Class D — file-out that is genuinely binary

`entities.zip.download` (streamed zip via `client-zip`), `templates.fill` /
`templates.fills.download` (DOCX/PDF `Uint8Array`), `time-entries.pdf.export`
(`buildMinimalPdf`), and
`views.table.export` in `xlsx`/`docx`. None of these is a pre-existing S3 object,
so there is no URL to presign without first materializing the bytes.

These need a **materialize-then-presign** step: run the handler, write the bytes
to the same organization/workspace-scoped `tmp/` prefix the upload staging path
uses, and return a presigned GET URL with a short TTL. That reuses
`presignDownloadUrl` / `auditedPresignDownload` in
`apps/api/src/lib/s3-presign.ts` and the existing 24h `stella-upload-stage=tmp`
lifecycle rule, so no new retention surface is created.

## What each client would get

**MCP** gets presigned URLs, never bytes. An AI client should not carry a DOCX
through its context window, and base64 in a tool result is both lossy on token
budget and unusable downstream. So:

- upload: `uploads.create` returns `{ uploadId, url, expiresAt, headers }`; the
  client PUTs the bytes itself and calls `uploads.update`.
- download: the materialize step returns `{ url, expiresAt, filename, bytes }`.

**CLI** gets local paths, because a human or an agent shell has a filesystem:

- `--file <path>` on upload leaves: hash -> presign -> PUT -> finalize, with
  best-effort `uploads.delete` on any failure after presign, mirroring
  `apps/web/src/lib/workspaces/mutations/use-create-file-entities.ts`.
- `--output <path|->` on download leaves: fetch the presigned URL and stream to
  the path, or to stdout for `-`.

The CLI's orchestration is a thin client over the same capabilities MCP sees.
There is no CLI-only server endpoint.

## Security invariants (unchanged)

- Upload URLs stay at `PRESIGN_URL_EXPIRY_SECONDS` (5 min) and remain bound to
  an exact `content-length` and `x-amz-checksum-sha256`, so a leaked URL inside
  the window cannot be reused for different bytes.
- Staging keys stay `${organizationId}/${workspaceId}/tmp/${uploadId}`, inside
  the STS session policy prefix enforced by `isS3KeyInSigningScope`.
- `authorizeUploadPurpose` continues to re-check the per-purpose permission
  (`entity:create`, `entity:update`, `agentSkill:create`) after the route-level
  workspace gate.
- Exposing a capability in fileless mode changes only which JSON modes are
  reachable. Scope, permissions, rate limit, and RLS are untouched, and the
  generic invoke path applies its own scope and destructive-confirm gates on top.
- Download URLs are minted per request with a short TTL and audited through
  `auditedPresignDownload`; the materialized object inherits the existing tmp
  lifecycle expiry.

## Implementation notes

**Naming.** The three upload endpoints are `uploads.create` / `uploads.update` /
`uploads.delete`, not `presign` / `finalize` / `abort`. The exporter accepts
only canonical action verbs and the closed `DOMAIN_ACTION_VERBS` list, so the
handler files were named for the canonical verbs; the REST paths (`/presign`, `/:uploadId/finalize`, `/:uploadId/abort`)
are unchanged, so no HTTP client is affected. Each capability carries a
description that states its step number and names the next call, which is what an
agent reads.

**Rate limiting.** Capability executors bypass the middleware mounted on `uploadsRoute`, so
the `upload-presigned` limiter (500/min, `API_RATE_LIMITS.upload`) does not
apply on the generic path. These capabilities inherit
`DEFAULT_INVOKE_RATE_LIMIT` (60/min per organization per capability), which is
**stricter** than the route, so the invariant in `capability-rate-limit.ts`
("never looser than the route it stands in for") holds without an override
entry. At two invokes per file that caps generic-path bulk upload at ~30
files/min; if that proves too tight, the fix is an explicit capability
rate-limit policy entry, not removing the default.

## Suppression accounting

`suppressed` must mean "cannot work over a file transport", not "nobody has done
the work yet". An exact-id ledger
(`apps/api/capability-file-transport-ledger.json`, checked by
`apps/api/scripts/capability-file-transport-guard.ts` over the catalog derived
in memory) lists every suppressed capability, so a newly suppressed capability
cannot appear without a reviewed ledger line. It lists a capability, not a
flag, and excludes an optional file input — so exposing a fileless mode is a
real burn-down that deletes its line, and re-suppressing one fails the guard.

`organization-settings.letterhead.update` requires a DOCX upload. The organization setting retains only the normalized headers, footers and page setup. A matter-scoped upload cannot stand in for the organization administrator’s source file. JSON clients can read the status and remove the letterhead with its revision.

`skills.resources.archive` returns a ZIP of the chosen files or folder.
Use `skills.export` for the whole package or `skills.get` for the text.

`skills.resources.download` returns the bytes of a single attachment with its
filename and media type. Generic JSON clients can read the resource text
through `skills.get` or retrieve the original as part of the archive from
`skills.export`. Neither operation returns an individual HTTP attachment.
