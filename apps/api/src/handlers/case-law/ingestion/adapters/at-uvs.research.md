# at-uvs publisher census

## Completeness census

Research date: 2026-10-16; pass A.

Registration authority: `adapter-registry.ts` / `ADAPTER_KEYS`; see
[the census scope and method](census.research.md). The registered source key is
`at-uvs`. This describes the registered publication corpus, not every case
handled by its courts.

- Recommended observation: `publisher-count`.
- Natural reconciliation axis: decision month; retain decision year separately when the
  publisher axis uses publication time or dataset position.
- Count surface: RIS OGD Hits.#text for Applikation=Uvs, decision texts only.
- Integration constraint: Preserve the application and month boundaries. Headnotes and decision texts are different artifacts.

### Publisher-index-first check

GET [https://www.ris.bka.gv.at/UI/Ogd.aspx](https://www.ris.bka.gv.at/UI/Ogd.aspx); query: publisher index or minimal listing,
no text term; retrieval date 2026-10-16; result: HTTP 200.
Evidence status: **official index retrieved; exact census query not executed**. The count-field identification above is based on
existing adapter readers and fixtures except where explicitly live verified.
No extra bulk query or corpus sweep was performed for this research.

Archived response SHA-256: `fc1850e4445fd193ea60582c53b36f286deec89f695f568b0f0876cabeec5787`.

The private research archive retains the response and request log. A blocked
request is `unverified`, never `none-found`; no count absence is inferred from
a landing page. Pass-B reconciliation is tracked in the census scope note.

## Terminal month check, 2026-12-19

The descending decision-text listing includes 2014-08-01 and 2014-01-17.
A second query for calendar 2014 returned exactly those two rows. Include
through August 2014 even though the institution closed earlier. The unbounded
total of 9,830 also includes a publisher date of 3001-04-25. Keep that
outlier visible in reconciliation and seek publisher clarification. Do not
infer a replacement date from the document identifier.

The open-ended ascending query from 2014-08-01 returned two decisions,
dated 2014-08-01 and 3001-04-25. The latter is JUT_VO_20010425_03202_00_00.
Scan the entire tail in the terminal month. Only that identity and date
together are a known discrepancy. Any other later decision requires a fresh
census before trusting the total. The scan reports discrepancies and keeps
each listing row intact, including its neighbours. Only the count probe
fails on an unexpected later or absent date. Other archives keep bounded
terminal months until their open-ended queries have been verified.
