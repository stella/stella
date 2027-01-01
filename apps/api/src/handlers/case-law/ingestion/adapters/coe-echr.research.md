# European Court of Human Rights

## Publisher surfaces

HUDOC exposes judgments and decisions through
`GET /app/query/results` on `hudoc.echr.coe.int`. A query names the
collection, language, and `kpdate` range. Its response supplies
`resultcount` and rows under `results[].columns`. The adapter retains the
selected metadata and verbatim row. `select=*` additionally exposes the
search text `contentbody`, alternate names for selected columns, sorting
keys, search-index administration fields, and execution metadata for
Committee of Ministers records.

The scope includes `HEJUD` and `HFJUD` in Judgments and `HEDEC` and
`HFDEC` in Decisions. The Court's admissibility decision collection starts
in November 1998. Older decisions and the `DECCOMMISSION` branch belong to
the Commission collection even where the type is `HEDEC` or `HFDEC`.
The Court's historic `HEJP9` Screening Panel decisions form a separate
collection. [HUDOC User Manual](https://www.echr.coe.int/documents/d/echr/HUDOC_Manual_ENG#page=16)

The source census also records the communicated-case, legal
summary, advisory-opinion, press-release, Committee of Ministers, and
non-official-language surfaces.

The original word-processing package is available at
`/app/conversion/docx?library=ECHR&id=<itemid>&filename=<itemid>.docx`.
The same record can have conversion HTML and a paginated rendition. The
DOCX retains named Word styles, structured lists and tables, and structural
footnote references. The stored envelope identifies the DOCX route and
references the original bytes. Placeholders and records with a confirmed
DOCX absence retain their listing and a typed metadata-only reason. They
count as stored records in the census and contribute zero to its text
count. Reconciliation checks those records again in batches of at most
twelve, with at least seven days between observations. An application
label by itself gives no proof of conversion availability. A decision
labelled `TEXT` returned a DOCX.

## Identity and enumeration

HUDOC assigns a different `itemid` to each language expression. Zubac's
Grand Chamber judgment has English item `001-181821` and French item
`001-182297`, both with `ECLI:CE:ECHR:2018:0405JUD004016012`. The earlier
Chamber judgment carries its own ECLI under the same application number.
The adapter records each exact `itemid` and the publisher's ECLI. The
ECLI links official language expressions of one work, including the
placeholder for an official language with no text. An expression without
an ECLI keeps its item identity.

The listing also exposes `sourcedocnumberowstext`, observed with the same
value as `itemid`. A malformed counted row is retained as listing-only
evidence. If either locator is usable, the archived row keeps that exact
identity. A row without either locator can be linked to a subsequent exact
locator when the other publisher fields match.

The historical ledger enumerates month and language, using the HUDOC
language codes `ENG` and `FRE` and lexicographic `itemid Ascending`
ordering. An over-cap date window is bisected and its child counts must
sum to the parent's count. Offset 9,999 was readable, while offset 10,000
on the same result set returned zero. The reported count itself exceeded
10,000. Dates are compared by day and the day a bound names is included,
so each date range is bounded by its first and its last day.
An individual day and language exceeding the cap stops enumeration for
that slice. The recorded queries did not show a day over the cap.
The reconciliation walker lists non-empty slices twice and
compares identities before recording coverage. The ingest frontier works
on closed UTC days. Late additions and corrections to earlier days are
covered by reconciliation. A change to the stored listing fields prompts
a fresh observation of that item.

## Completeness census

Recordings cover a paired Grand Chamber judgment, a Chamber judgment with
a separate opinion, a Committee judgment, an inadmissibility decision, a
pre-1998 judgment, a French-only work, and listed placeholders.

A wildcard listing recorded 158 fields, including query rank. The source
inventory accounts for the unfiltered recording. It excludes the duplicate
index rendition in `contentbody`, its administrative fields, duplicate
aliases, and fields for Committee of Ministers records.

The four official-language type codes yielded the following unfiltered
counts, including placeholders and decisions from the Commission. The
adapter's decision scope additionally applies the November 1998 cutoff
and Commission branch exclusion.

| Publisher type | English | French |
| -------------- | ------: | -----: |
| Judgment       |  29,470 | 29,470 |
| Decision       |  33,745 | 21,791 |

Two post-cutover non-placeholder records in the four types were labelled
with a source application other than Word. The record dated 2009 was
labelled `ACROBAT` and its DOCX availability was unmeasured. The
record dated 2010 was labelled `TEXT` and served a DOCX.
