# stella data export format, version 1

An organisation owner or admin can export what the organisation keeps in
stella through the `data-exports.*` capabilities (API, MCP and CLI). The
export is a set of ZIP parts plus one export manifest.

Scope: every client matter of the organisation with its folders, documents
(all live versions, or only current ones), tasks, time entries and
invoices, expenses, and the organisation's contacts, clauses, templates and time
entries without a matter. Not included: personal matters (matters without
a client, which belong to one member), private drafts, kept copies of unsaved
changes, deleted document versions, `link` entities, and custom property values.
Only the author can download a kept copy from the document. A legal hold
preserves the copy without adding it to the archive.

The machine-readable
contract is [`stella-data-export.v1.schema.json`](../../apps/landing/public/schemas/stella-data-export.v1.schema.json),
published at <https://stll.app/schemas/stella-data-export.v1.schema.json>,
generated from `apps/api/src/handlers/data-exports/manifest-schema.ts`
(`bun apps/api/scripts/generate-data-export-schema.ts`).

## Files

| File                                   | What it holds                                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `export-manifest.json`                 | `kind: "export"`: every part with its file name, size, SHA-256 and matter ids; totals; files that need attention (`problems`). |
| `stella-export-<id>-part-NN-of-MM.zip` | One part. Parts target about 2 GiB and split only between matters, so every part is usable on its own.                         |

Inside each part:

```
parts/part-<n>/manifest.json         kind: "part"; everything in this part
parts/part-<n>/README.txt
parts/part-<n>/SHA256SUMS            SHA-256 of every other entry
organization/                       part 1 only
  seller-profiles.json / .csv
  clause-categories.json / .csv
  template-categories.json / .csv
  contacts.json / .csv
  contact-relationships.json / .csv
  clauses.json / .csv               JSON carries versions and variants
  templates.json / .csv             JSON carries versions
  invoices-without-matter.json / .csv  client invoices with lines and payments
  time-entries-without-matter.json / .csv
  templates/<name>/<file> (v<n>).<ext>
matters/<matter name> [<reference>]/
  matter.json                       with linked contacts and their roles
  tasks.json / .csv                 JSON carries assignees
  expenses.json / .csv              all expenses, whether invoiced or unbilled
  time-entries.json / .csv
  invoices.json / .csv              JSON carries invoice lines and payments
  documents/<folders>/<file>        current version of each document
  versions/<folders>/<file> (v<n>).<ext>   earlier versions
```

Each export stores one path plan before packing. Matter directories, record
files, document versions, templates and per-part metadata draw from the same
namespace across all parts. The stored plan also fixes document versions and file identities, including the version selected by `versions="current"`. Packing and resumed attempts read those identities and report unavailable planned items in `problems`. Resumed attempts reuse those paths even if names
change; files and folders added after planning belong to a later export.
Extracting all ZIP parts into one directory preserves every planned file.

Paths use at most 4096 UTF-8 bytes in total and 255 UTF-8 bytes per segment.
Deep folders flatten to the nearest fitting ancestor; parent IDs retain the
original hierarchy in the manifest. The schema's `x-maxUtf8Bytes` and
`x-maxSegmentUtf8Bytes` keywords state these byte limits. Importers apply them
to the UTF-8 encoding, alongside the standard JSON Schema constraints.

## Rules an importer can rely on

- Identity is the id, never the path. Every matter, folder, document, version
  and file carries its stella UUID; records refer to each other by id.
- Every file listed in a manifest is in the same part, at `path`, with the
  listed `sizeBytes` and `sha256` (lowercase hex, of the bytes in the
  archive). `problems` lists files that need attention: `missing` and
  `fetch_failed` files are not in the archive; a `checksum_mismatch` file is
  in the archive as stored, and `recordedSha256` is the checksum recorded
  when it was uploaded. A `matter_unavailable` entry names a matter that
  was planned for the part but could no longer be read when the part was
  built (deleted, or no longer visible); none of it is in the archive. A
  `planned_item_unavailable` entry identifies a planned document, version or
  folder that can no longer be read.
- `documents[].currentVersionId` names the version current when the plan was
  stored; `versions` follows the planned version order. With
  `scope.versions: "current"` only that planned current version is present.
  Planned versions deleted before packing are reported in `problems`.
- JSON record files are arrays of objects, one per stored row, with
  camelCase keys, ISO 8601 UTC timestamps, dates as `YYYY-MM-DD`, and money
  as integer minor units next to a `currency`. JSON is canonical.
- CSV files are UTF-8 with a byte order mark and CRLF line ends. A cell that
  starts with `=`, `+`, `-`, `@`, a tab or a line break is prefixed with a tab
  so spreadsheets do not run it as a formula; read the JSON for exact values.
- Paths are NFC-normalised UTF-8 (the ZIP UTF-8 flag is set on every entry),
  free of control characters and Windows device names, and unique under case
  folding, so a part extracts without collisions on any common file system.
  A clashing name gets ` (2)`, ` (3)`, ... before its extension.
- Already-compressed files (PDF, Office Open XML, images, archives) and
  any file over 8 MiB are stored; smaller text, JSON and CSV are deflated.
  Stored document files are streamed into the archive, so their entries use
  a data descriptor (flag bit 3) after the data; read parts through the
  central directory (every desktop unzip tool does). ZIP64 records appear
  only where a size, offset or entry count needs them.

## Checking an export

`parts/part-<n>/SHA256SUMS` is in GNU coreutils `sha256sum` format: one
`<lowercase hex>  <path>` line per other entry of the part, the manifest
included, sorted by the path's UTF-8 bytes, with LF line ends. Extract the
part, then run from the folder it was extracted into:

```sh
sha256sum -c parts/part-01/SHA256SUMS            # Linux
shasum -a 256 -c parts/part-01/SHA256SUMS        # macOS
```

```powershell
# Windows PowerShell: prints only the files that differ
Get-Content -Encoding UTF8 parts/part-01/SHA256SUMS | ForEach-Object { $h, $p = $_ -split '  ', 2; if ((Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash -ne $h) { "FAILED $p" } }
```

That `SHA256SUMS` is the file stella wrote shows when its own SHA-256
(`sha256sum parts/part-01/SHA256SUMS`, `shasum -a 256 ...` or
`Get-FileHash ...`) equals the part's `checksumsSha256`. stella records it
in the audit log (the data export's entry, with `part`) in the same
transaction that stores the part, and `data-exports.get` returns it with
each part. It is not in `export-manifest.json`, whose format version 1
schema has no field for it.

## Versioning

`format` is `stella-data-export`; `formatVersion` is an integer. The schema
rejects unknown manifest fields, so any change to the manifest's shape
increments `formatVersion` and adds a new schema file next to this one.
Columns inside JSON record files may grow within a version; an importer
should ignore keys it does not know there.
