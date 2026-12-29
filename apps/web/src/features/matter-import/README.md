# Matter imports

Choose **Import matters** in the matters list. Map columns to the matter name,
optional reference and optional client. Review the rows and confirm the count
before creating anything. A client must match one existing contact by name.
Missing or ambiguous matches are skipped. Leaving the client column unmapped
creates matters without clients. The preview checks visible active and archived
matters and earlier valid rows for a matching reference or a matching name and client when no reference is supplied. Distinct references can share a name.

Review suggested matches individually. **Use match** sends linked records to
the selected matter and preserves its current details. Verify the client and
reference first. **Skip** leaves out the matter and its linked records.
For automated jobs, resolve duplicates before submitting the package.

## Input

See [Export layouts](./export-layouts.md) for recognized spreadsheet
headings and ZIP packages with CSV tables.

The first row of a UTF-8 CSV or TSV file or the first visible worksheet in
an XLSX file supplies the headings. CSV accepts commas, tabs or semicolons.
Use text cells for identifiers with leading zeroes. XLSX reads the stored
values without formatting and rejects formulas and error cells. Each file
can contain up to 10,000 records and 256 columns and must fit in 5 MiB.

A JSON file holds an array of flat objects. Use strings for identifiers.
Each supplied id must be unique within the input.

```json
[
  {
    "id": "m-27",
    "name": "Lease review",
    "reference": "007",
    "client": "North"
  }
]
```

The downloadable JSON report records each source ID, row, outcome and,
on success, the created workspace ID. XLSX rows use worksheet row numbers. Delimited files use
the starting line of each record. JSON objects without an ID get a positional key.
These keys are local to the input. Save the report before closing the dialog
if later imports need to link related records. The server creates each matter
independently. A failed row leaves earlier successes in place.

## Adding a reader

Implement the MatterSource interface in matter-source.ts. Flatten the source
into ordered headings and records with unique IDs and cell arrays. A reader
may propose column indices when the source has known field semantics.
Register file extensions in the readers map. Other input types can call
prepareMatterSource directly. Keep lookups, validation, duplicate checks and
writes in the shared previewMatters and runMatterImport steps. The contract
test in matter-source.test.ts runs three different inputs through these steps.

## Saving mappings and continuing a run

Download the column profile after mapping a table. Load it after selecting the
next export with the same headings. To resume an interrupted batch, load its
result report with the unchanged input in the same organization. If a reply
was lost and remains unconfirmed, the importer holds that row for manual
checking. Confirmed rows keep their destinations and the mapping stays fixed.

## Linked records

Download the matter result report. Open **Import matters**, choose **Import
linked records**, and select that report and a second JSON file. Use the
provided example as a starting point. Each record needs a unique string
`id` within its kind and destination. Set `matterId` to the report's
`sourceId`. Only newly created or restored active matters in this
organization are resolved. Review each destination before confirming.

- A contact creates a new contact and links it in the other role.
- A task can include an ISO due date, priority and status.
- A time entry records the importing user's work in minutes with its date,
  time zone, narrative and billing flag.
- A document names a separately selected file. Use unique file names.
- A draft invoice takes either existing approved time entry IDs or one manual
  line. Amounts are in minor currency units and tax rates in basis points.
  Importing creates drafts only and does not issue or send invoices.

Download the progress file after stopping. To continue, supply it with the
same account, matter report, record IDs and order. The importer skips completed
records and checks their contents and document bytes. You can correct an
unstarted or rejected row. Keep rows with a saved upload, draft or contact
unchanged so the importer can finish them. A contact, upload or draft can complete a
first step before a later step fails. Check these before retrying, particularly
after the server's one-day replay window. Keep reports private.

## Import a migration ZIP

Choose a ZIP under **Import matters**. Review and confirm the matters, then
check the destination of each linked record before confirming the second
step. Keep both reports. If you close the dialog, select the same ZIP and
load the matter report, then load the linked receipt before continuing.
Resolve any unmatched rows before continuing, or explicitly skip them
if you want to omit their records too.

Use two UTF-8 JSON arrays at the root and put the original files directly
under `documents/`. The whole ZIP must fit in 256 MiB both compressed and
expanded. Each manifest supports up to 10,000 rows and 10 MiB.

`matters.json` is required. Each matter needs a unique string ID and name.
The optional client field must identify a single existing contact by name.

```json
[{ "id": "m1", "name": "Lease review", "reference": "007" }]
```

Omit `records.json` for a matters-only import. Otherwise use the linked
record format above. Each `matterId` references a matter in this archive.
Each document needs one matching file, here `documents/Lease.pdf`.
Package invoices use a manual line because a new matter has no approved
time entries. The amount is in minor units. No invoice is issued.

```json
[
  {
    "kind": "contact",
    "id": "c1",
    "matterId": "m1",
    "type": "person",
    "displayName": "Alex Lee"
  },
  { "kind": "document", "id": "d1", "matterId": "m1", "fileName": "Lease.pdf" },
  {
    "kind": "task",
    "id": "t1",
    "matterId": "m1",
    "name": "Review renewal clause"
  },
  {
    "kind": "time",
    "id": "h1",
    "matterId": "m1",
    "dateWorked": "2026-03-01",
    "timezoneId": "Europe/Paris",
    "durationMinutes": 45,
    "narrative": "Lease review"
  },
  {
    "kind": "invoice",
    "id": "i1",
    "matterId": "m1",
    "invoiceDate": "2026-03-01",
    "currency": "EUR",
    "line": {
      "description": "Review",
      "amountMinor": 12500,
      "vatRateBps": 0,
      "vatTreatment": "not_vat_payer"
    }
  }
]
```

## Background imports on a server

The web dialog runs while the tab is open. To run independently of a
browser, submit the same package on a server with the repository's Bun
dependencies installed. Choose one execution method per package. The
server queue and browser reports are separate.

Run from `apps/web` as a dedicated OS user. Set `STELLA_SERVER_URL` and
`STELLA_API_KEY` through the server's secret manager. Use a key scoped to
the intended organization and authorized for the records in the ZIP.
Time entries are attributed to the authenticated user. Keep the queue on
private, encrypted local storage with enough space for the archive and
SQLite journal. The directory must be owned by this user with mode 0700.

```sh
worker=scripts/migrations/main.ts
queue="$HOME/.stella-imports"
bun "$worker" "$queue" submit "$organizationId" migration.zip
bun "$worker" "$queue" work
bun "$worker" "$queue" status "$jobId"
```

Submission checks the target organization and the package and returns a
job ID. Schedule `work` with a service manager to drain queued jobs
periodically. One worker holds the directory lock at a time. Use the same
server URL and credential as the submitter. Submitting identical bytes
under the same credential returns the existing job. Completion removes
the archive from the queue and retains destination receipts. Protect
the queue and backups as client data.

Progress counts matters with explicit references first, then automatically
numbered matters, then linked records. Each group keeps its manifest order.
`pause JOB` stops before the next record. `resume JOB` requeues a paused
job or one held before a write. Run `work` again after a crash. It resumes
from committed receipts and holds uncertain writes for review. Check
`status JOB` for the zero-based pending position and any partial contact,
draft or upload ID. Reconcile this step with the destination before
choosing either command below. Stop the worker before reconciliation.

- `confirm JOB POSITION DESTINATION_UUID` records a verified, fully completed
  write and requeues remaining work. Check the matter ID carefully because
  it determines where later records go.
- `retry JOB POSITION` retries an incomplete step using its saved partial
  ID and the same request key. Check that the missing write did not already
  succeed. Retries stop 24 hours after the first attempt. After that, verify
  the outcome and confirm the completed record.

### In-app background jobs

Run the worker under a supervisor with the server credentials above.
Set `STELLA_MIGRATION_ORIGIN` to the exact HTTPS web origin without a
trailing slash. Set `STELLA_MIGRATION_CODE` to a separate secret generated
from 32 random bytes encoded as unpadded base64url. Treat this code as a
bearer credential. Anyone with the code and access to the endpoint can
submit and manage imports as the worker account. Share it only with trusted
import operators. Keep the API key on the server.

```sh
bun scripts/migrations/main.ts "$queue" serve "$organizationId"
```

Proxy the exact path `/migration-worker` on the web origin to the worker on
127.0.0.1, port 8817 (override with `STELLA_MIGRATION_PORT`). Restrict access
to operators. Forward HEAD and POST with Origin, Authorization,
X-Stella-Organization, Content-Type and Content-Length. Allow ZIP uploads up
to 256 MiB. Preserve the X-Stella-Migrations response header. Strip cookies
and disable caching and logging of credentials and bodies.

A job that needs review shows the reason and the next step. The dialog
receives only a reason code. Use `status JOB` on the server to read the full
message. A step that started more than 24 hours ago can no longer be retried
there: check the destination and use `confirm`.

Open **Import matters** and connect with the access code. Wait until the job
appears in history before closing the tab. Return to check progress or pause
and resume work. Stop the service before manual reconciliation or running
`work`. Use a separate queue directory for each server, organization and API
key, including after key rotation. Retain the old queue for its receipts.

History covers worker jobs. Keep the downloaded reports for interactive
imports. Archiving a completed job moves only matters the worker recorded
as created into the archive, including any later edits. Restore them from
the matter archive if needed. Reused matters, manual confirmations and
older receipts without creation evidence are excluded. Linked data stays
in place and address-book contacts remain available.
