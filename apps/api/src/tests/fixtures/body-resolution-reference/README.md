This synthetic behavior snapshot records 234 configured coordinates: a
216-cell matrix and 18 named regressions. The 124 normalized reference states
are stored once; the cells map to those states and 19 distinct output records.
The 108 configured redacted matrix coordinates represent six source/collection
controls and 102 normalized duplicates, rather than 108 independent body inputs.
Every coordinate also retains its full input fingerprint, including pointer
variants that intentionally share one reference behavior.

Snapshot SHA-256: `40b137734a5b023c44112efa4a18a8af27702f3de2e929b5260c4c0733a200fb`

Only synthetic inputs and recorded outputs are committed. The test runs the
current real public reader with fresh database/object state. `stored` is the
read as served; `hydrated` is the same read with another document put in place
of one the queue has not fetched yet, the seam the development reparse uses.
It contains no historical executable modules, Git access, network reference,
live-source hash pins, or moving-main reference implementation. The recorded
inputs use deterministic identities, with the current decision identity
represented by `$decision` inside shared state data.

Each output retains selected document/source/provenance, legacy flags,
ordered paragraph and anchor identities, citation offsets, saved selectors,
and the count of replaced documents (`hydrationStarts`). Flag tuples are ordered as `hasDocument`,
`documentPending`, `documentReadFailed`, `documentUnavailable`. Text tokens are `[SHA-256 first 128 bits, UTF-16 length]`;
current full regenerated text is hashed before comparison. Paragraph tuples
are `[id, anchorId, type, role, textToken, canonicalInlineToken]`. Piece tuples
are `[anchorId, textToken]`; citations and selectors retain exact offsets and
quoted citation text. Full SHA-256 values bind normalized state and input
identity; the complete sorted-key JSON snapshot has the digest above.

Existing visible paragraphs and anchors must remain, with exact selection
and ordered text where the reference already has a body. Supplementation may
fill an empty body while preserving all existing content. Legacy flags and
whether a document is replaced remain independently checked. Named stored and
hydrated responses pass through the real API response builder and mobile
HTTP parser/page model. Every successful response, including the matrix, also
checks the selectable anchors from server-rendered web markup and MCP text/passage projection.

Update this snapshot deliberately only alongside a visible-content behavior
change and its reason in the same PR. Do not refresh it for unrelated source
changes or to make a failing compatibility assertion pass.


The identity extension appends 60 coordinates, for 294 total, without updating
any of the original 234 input mappings, 124 states or 19 output records. The test
reconstructs that original prefix and verifies its original digest. New inputs
cover generated plaintext identity collisions and arbitrary publisher identities;
single headnotes, syllabus and summary blocks; publisher-role permutations with
mixed field/block precedence; legalSentence, abstract and summary fields alone;
and sections present without a structured body. These cases are added because
plaintext supplementation must preserve unique publisher anchors and saved
selections. Every stored and hydrated response checks unique block identities
and anchor identities, and each saved selector must resolve exactly once.

Not yet covered: the remaining review inventory is retained verbatim below.
The section-only inputs above cover that item of the first bullet. W and C refer
to the oracle worker and comparison helper; D refers to the decision handlers.

- VERIFIED: W:338–475 fixes sections empty, language sk, default identifier type, AST shape/version, and paired corpus keys/hash. Add sections without AST, independent/missing/stale pointers, storage modes, tombstones, parser revisions, language alternates, wire/internal projections, hidden roles, tables/images/footnotes and malformed mobile envelopes. URL-without-deferred-adapter is already covered. Other gaps here remain unverified defects.
- VERIFIED: W:377–436 lacks multiple contributing sections, competing editions/sources, conflicting context, legacy raw collections and unavailable/corrupt snapshots; branches include D/collection-body.ts:263–284,403–408. No additional regression established.
- VERIFIED: text/inline hashes preserve content adequately; projectionDigest omits presentation attributes. W:666 omits heading level, numbering, notes, image/table attributes. Mobile checks only named cases and recomputes “previous” blocks from current responses; headnote is unasserted (C:162; apps/mobile/src/test-support/decision-page-response.ts:32).
- VERIFIED: read counts are collected but unasserted (W:805); caches reset (:765), fetch always succeeds (:752). Add warm/concurrent reads, timeouts, shared-corpus reparse, attributed callers, completion races and unavailable-reason assertions. D/get.ts:823 introduces optional reads; no performance regression measured.


Seven additional collision coordinates enumerate the first actual generated
identity for each rendered publisher field, plaintext and collection addition,
plus asymmetric ID-only and anchor-only plaintext collisions. They extend the
identity invariants without changing the original compact 294-coordinate
recording. Every withheld addition must also have a full recorded reference;
a missing reference fails rather than substituting a current-rendered control.

The last coordinate prints its case number as the court does, above the text.
No recorded input does, so a recording cannot notice that line going missing:
the web, mobile and MCP text must each hold it exactly once, whatever the
record states beside it.

Web saved selections use anchors; mobile block keys use IDs. These namespaces
remain separate. Supplementation never changes publisher or generated identities.
The admission check includes every raw AST block, rendered container and derived
selectable anchor, plus the actual search-piece generator. A host in a reserved
generated family, or a duplicate in the full proposed identity sets, withholds
the addition. A withheld addition retains the established selected document,
which may be a collection, including its preexisting ambiguities. Nothing is
renamed or deleted, and the diagnostic stays internal.

Recorded reference outputs for reader surfaces live in
`full-output-snapshot.json`. They retain complete API fields, literal server HTML
with reader controls enabled or disabled, each with and without annotations, mobile page data or its
actual typed HTTP error, and the full MCP result. The source reference is
`04ee05ef2fcc20eb4d11960375884ff591da2089`. The value graph shares repeated data;
its fixed decoder restores the deterministic decision identity and reconstructs
every original string, including the complete HTML. No text is replaced by a
hash or truncated. Full output data SHA-256:
`a66bf7b44fc66e83e5a55c7780edfc462647ef91528d803e2ff10ac85df0ca60`.

Every comparison of recorded and current reader markup first removes the
`class` attribute from both sides; the stored snapshot keeps its recorded
bytes. Text, element structure, ids, anchors, aria-* and data-* attributes are
compared exactly. Styling is deliberately out of this oracle's scope: the UI
suites own it, so a presentation change in `@stll/ui` needs no capture update.
The API response of a whole read is compared without its `documentWindow`,
which says how much of the document a read carries; every recorded read is
whole, and a head read would keep its window and differ.

The full-output comparisons preserve 63 stored or hydrated states exactly.
Another 21 states deliberately expose an empty stored AST as null with typed
availability: existing plaintext remains unchanged, and an unavailable document
gains no invented text. Full response fields outside that projection remain
identical. Additional withheld states require a recorded full reference before
they can pass. The original 294-coordinate data file remains byte-identical.
Update full references deliberately alongside the visible behavior change and
its reason in the same PR; unrelated source changes never refresh the baseline.

To re-record the full outputs, run from `apps/api`:

    bun scripts/record-body-resolution-full-output.ts

It replays all four slices through the current reader, records exactly the
frames and hydration counters the file already holds (supplemented frames keep
their recorded pre-change output, except the web views of those that already
showed text, and preserve-frame fields and views the
oracle reads as equal keep their recorded bytes), rewrites
`full-output-snapshot.json` and, of `review-output-snapshot.json`, only the web
views that are compared whole, and moves their digests here and in
`body-resolution-full-reference.ts` and `body-resolution-review-reference.ts`
together. Run it only with a deliberate
change to what the reader renders, and state that change and its reason in the
same PR. Never run it to make a failing oracle pass, and review the recorded
difference before committing it. Adding or dropping a recorded cell is a change
to the oracle itself, not a re-record. The encoder's test re-encodes the
committed file byte for byte.

The web views of decisions with top matter were re-recorded when each block
began to say in words who wrote it, where its source establishes that, and
otherwise only where it was published, in place of a badge that said "Court"
on every block.

The web views were re-recorded, those of the review outputs too, when the page
took over naming the decision. These are all the differences, `class` aside:

- the reader no longer writes a line of its own above the text, which put the
  court and the case number together from the record ("Synthetic Court, 1 Cdo
  1/2026");
- the blocks before the text stand in one section, a legal sentence is always
  open instead of folding, and a block that folds shows an arrow;
- the article and the lines that say who wrote a block state their text
  direction;
- spacing between those elements, and the ids React generates around them.

No word of the decision, no order and no anchor changed, and no API, mobile or
MCP output did. A case number the court printed is part of the text and stays;
the last coordinate checks it.

The web views were re-recorded when every fold took the shared
`DisclosureChevron`: a closed block shows an arrow towards its text instead of
one pointing down, and that icon names its `data-slot`. Nothing else in the
markup differs, `class` aside, and no API, mobile or MCP output changed.

Mobile retains its null-or-blocks HTTP boundary and consumes optional typed
availability. HTTP and mobile accept an optional, nullable
`bodyUnavailableReason`; available bodies carry null. MCP keeps its established
omission when available. Unavailable bodies carry the same non-null reason on
each surface. The available intended cases also compare the complete MCP result
against the recorded reference, so omission versus null remains checked.
Publisher prose selected into the API headnote remains visible.
Independently rendered metadata abstracts or summaries beside another headnote
remain a separate follow-up.

## Additional reader surfaces and completeness outcomes

`review-output-snapshot.json` extends the reference from the same BASE code
with the same public-surface capture. It records missing and corrupt preferred
collection snapshots, redistribution withdrawn before admission and during a
deferred fetch, and two headnote-only documents with stored plaintext. One of
the plaintext fixtures also includes publisher text fields. Collection and
withdrawal outcomes compare the full recorded response. The eligible pending
read before a later withdrawal adds its typed pending reason, and the response
withheld during that deferred fetch keeps the prepared read's fields, adding
its typed unavailable reason. The plaintext cases
check that the web and mobile readers offer the same added text and preserve
the mobile blocks the baseline already produced.

The reference also records full MCP reads with `metadata` and `textFields`
requested. The full read supplies the decision text. Browser frames are
server-rendered with reader controls enabled or disabled. Saved-selection
quotes come from the web reader's DOM selection function on that markup.
React client hydration is outside this oracle's scope. Mobile coverage
records the page model returned by the real HTTP parser and page builder.

The MCP entry of the pending read before a later withdrawal carries the
decision's metadata and publisher link beside its pending status: a read never
fetches, so the entry states what the row holds.

The MCP `bodySource` of the two section-collection cases records its publisher
link as `source_url`, the MCP surface's one snake_case payload key; the rest of
the capture keeps the BASE outputs.

A read whose source withdrew redistribution during the deferred fetch names
that hold as its body reason (`withheld`), which the web capture renders.

Review snapshot SHA-256: `d39342978749341d445f63b9a2b0430ff32761f864e26baefac8b0f5aa67b04e`.
