# Spain constitutional supplement

Research date 2026-12-19.

## Decision

Use the [daily gazette API](https://www.boe.es/datosabiertos/faq/boe.php)
for the Tribunal Constitucional supplement only. Read section T, department 1410. Retain the issue and item identifiers and the original format links.
Retrieve the Spanish HTML text, including separate opinions. The
[robots policy](https://www.boe.es/robots.txt) excludes XML detail requests.
Keep the publication identity of a correction separate from the decision it
concerns, even where an ECLI or proceeding number appears in both.
An unchanged summary cannot establish that the HTML still lists the same
corrections. Reconciliation rereads each HTML detail on its publication
slice's next walk. Budget one detail request per HTML item in addition to
the summary, sharing the three-second publisher interval.

The [reuse terms](https://www.boe.es/informacion/aviso_legal/index.php?lang=es)
allow public redistribution. Preserve the linked source credit appropriate
to copies or derivatives under IV.2, publication dates, rights metadata and
meaning. Identify modifications, avoid implying official status and respect
third-party and personal data restrictions.

## Completeness census

Reconciliation enumerates each closed date from one summary after checking
`robots.txt` for the summary path and every detail path. The crawl reads one
daily summary per day (up to 25 items per cycle within the page deadline) and
checkpoints the date and last BOE ID if an oversized or slow day splits across
cycles. It resumes in ascending ID order even if the listing is reordered or
the previous ID disappears. Items disallowed by `robots.txt` are never
requested, are stored listing-only as publisher-withheld (`robots-disallowed`),
and are rechecked on a bounded cadence (`textlessHeldRecheck`) in case access
is later restored. The adapter requests `robots.txt` with
`Accept-Encoding: identity`, requires a matching `Content-Length`, and stops
when the file lists fewer documents than `parseBoeRobotsTxt` accepts.
Reconciliation covers later changes behind that cursor.
Enumerate items by BOE identifier across issues, including corrections. Count
distinct listed items by publication year only after reconciling all its dates.
A failed read leaves the year incomplete. No annual total endpoint was found.
Annual totals are open (`unknown`, reason `incomplete-enumeration`) for every
year. The table counts only the sampled issues.

| Publication year | Summary observed on 2026-12-19                                                                                                                                    | Supplement items observed | Annual coverage |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------: | --------------- |
| 1981             | [BOE-S-1981-47](https://www.boe.es/datosabiertos/api/boe/sumario/19810224) (5) and [BOE-S-1981-89](https://www.boe.es/datosabiertos/api/boe/sumario/19810414) (6) |                        11 | Two days        |
| 2025             | [BOE-S-2025-168](https://www.boe.es/datosabiertos/api/boe/sumario/20250714)                                                                                       |                        11 | One day         |

The census is partial for the court. [Article 86.2](https://www.boe.es/buscar/act.php?id=BOE-A-1979-23709#a86)
allows selective publication of orders. Of one [court order inspected](https://hj.tribunalconstitucional.es/HJ/es/Resolucion/Show/31484),
one lacked a gazette number and date (ATC 22/2025). This observation
measures missing linkage only. It cannot establish the total number of
unpublished orders. Court-only orders remain `gap:out-of-scope` with reason
`not-published-in-boe-supplement`.
Provision references remain `gap:unverified` pending an identity scheme.

## Sample checks

The two observed 1981 issues contain 11 distinct items, including
[BOE-T-1981-8597](https://www.boe.es/diario_boe/txt.php?id=BOE-T-1981-8597),
a single correction citing four decisions. The original
[BOE-T-1981-4521](https://www.boe.es/diario_boe/txt.php?id=BOE-T-1981-4521)
links back to that correction. Keep both records and both directions.

On 2026-12-19, all non-whitespace characters in the HTML text region matched
an independent extraction in source order for those two items and
BOE-A-2025-14588, BOE-A-2025-14589 and
[BOE-A-2025-22788](https://www.boe.es/diario_boe/txt.php?id=BOE-A-2025-22788).
The last includes four separate-opinion headings.
