# Matter export layouts

## Single report

Open a UTF-8 CSV or TSV file, or an XLSX workbook. The first visible
worksheet supplies the table. The first row contains headings, in any order.
Case, whitespace, underscores and hyphens in the report headings are ignored.

| Required headings                         | Source key                                         | Suggested name | Suggested reference                                                   | Suggested client |
| ----------------------------------------- | -------------------------------------------------- | -------------- | --------------------------------------------------------------------- | ---------------- |
| `Matter`, `Description`, `Client`         | `Matter ID` or `ID` if present, otherwise `Matter` | `Description`  | `Matter`                                                              | `Client`         |
| `Matter ID`, `Matter Name`, `Client Name` | `Matter ID`                                        | `Matter Name`  | Optional `File Reference`, `Matter File Reference` or `Matter Number` | `Client Name`    |

Each explicit ID must be nonempty and unique after trimming. Store keys like
`0007` as text in spreadsheets to retain leading zeroes. A report without
an explicit ID uses `Matter` as its key when every reference is filled in and
unique. If any reference is blank or repeated, a single spreadsheet uses the
original row numbers for every row and keeps the reference cells for review.

Correct any duplicate headings used in the selected layout and choose one
reference column. Repeated headings outside the mapping are allowed. A report
matching both layouts needs correction before preview. Other layouts open with
the usual column suggestions and use the original row numbers as source keys.
All original columns in a single report remain available for mapping in preview.

## Related CSV tables in one ZIP

Place `matters.csv` at the archive root. Choose the exact field names below
or one of the report layouts above. Only the mapped fields and source key are
used from a report inside a ZIP. Each other table is optional. Include at
least one record in each table you supply. Use comma-separated UTF-8 CSV
with a header row. Quote values containing commas or line breaks. Leave
optional cells empty. Use one layout per archive. The JSON manifest format
has its own root files.

| File            | Required columns                                                                                        | Optional columns                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `matters.csv`   | `id`, `name`                                                                                            | `client`, `reference`                                               |
| `contacts.csv`  | `id`, `matterId`, `type`, `displayName`                                                                 | `email`, `phone`, `notes`                                           |
| `tasks.csv`     | `id`, `matterId`, `name`                                                                                | `dueDate`, `priority`, `status`                                     |
| `time.csv`      | `id`, `matterId`, `dateWorked`, `timezoneId`, `durationMinutes`, `narrative`                            | `billable`                                                          |
| `invoices.csv`  | `id`, `matterId`, `invoiceDate`, `currency`, `description`, `amountMinor`, `vatRateBps`, `vatTreatment` | `dueDate`, `invoiceNumber`, `reference`, `notes`, `exemptionReason` |
| `documents.csv` | `id`, `matterId`, `fileName`                                                                            |                                                                     |

ZIP tables always require unique nonempty source keys for linking.
Every `matterId` must match a source key in the matters table. For each
matter, the row IDs must be unique within each table. Put each listed file
at `documents/<fileName>`, using its exact basename. Each file must appear
in the documents table once. Subfolders inside `documents/` are unsupported.

Use `person` or `organization` for contact type. Enter dates as `YYYY-MM-DD`,
time zones as IANA names such as `Europe/Prague`, and booleans as `true` or
`false`. Each invoice row supplies a manual line. Use whole currency minor units
and basis points for VAT. For example, EUR 12.50 uses `1250`, and 21% uses
`2100`. The table and JSON readers share validation of all records and files.

Example root files for a matter and one related task:

```csv
id,name,client,reference
007,Lease,North,X1
```

```csv
id,matterId,name,dueDate
t1,007,Review,2026-03-05
```
