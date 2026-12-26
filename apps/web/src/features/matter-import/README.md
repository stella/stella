# Matter imports

Choose **Import matters** in the matters list. Map columns to the matter name,
optional reference and optional client. Review the rows and confirm the count
before creating anything. A client must match one existing contact by name.
Missing or ambiguous matches are skipped. Leaving the client column unmapped
creates matters without clients. The preview checks visible active and archived
matters and earlier valid rows for a matching reference or name and client.

## Input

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
on success, the created workspace ID. Spreadsheet rows use the logical record
number including the header. JSON objects without an ID get a positional key.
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
