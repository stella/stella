This synthetic behavior snapshot records 234 configured coordinates: a
216-cell matrix and 18 named regressions. The 124 normalized reference states
are stored once; the cells map to those states and 19 distinct output records.
The 108 configured redacted matrix coordinates represent six source/collection
controls and 102 normalized duplicates, rather than 108 independent body inputs.
Every coordinate also retains its full input fingerprint, including pointer
variants that intentionally share one reference behavior.

Snapshot SHA-256: `40b137734a5b023c44112efa4a18a8af27702f3de2e929b5260c4c0733a200fb`

Only synthetic inputs and recorded outputs are committed. The test runs the
current real public reader and hydration gate with fresh database/object state.
It contains no historical executable modules, Git access, network reference,
live-source hash pins, or moving-main reference implementation. The recorded
inputs use deterministic identities, with the current decision identity
represented by `$decision` inside shared state data.

Each output retains selected document/source/provenance, legacy flags,
ordered paragraph and anchor identities, citation offsets, saved selectors,
and hydration starts. Flag tuples are ordered as `hasDocument`,
`documentPending`, `documentReadFailed`, `documentUnavailable`. Text tokens are `[SHA-256 first 128 bits, UTF-16 length]`;
current full regenerated text is hashed before comparison. Paragraph tuples
are `[id, anchorId, type, role, textToken, canonicalInlineToken]`. Piece tuples
are `[anchorId, textToken]`; citations and selectors retain exact offsets and
quoted citation text. Full SHA-256 values bind normalized state and input
identity; the complete sorted-key JSON snapshot has the digest above.

Existing visible paragraphs and anchors must remain, with exact selection
and ordered text where the reference already has a body. Supplementation may
fill an empty body while preserving all existing content. Legacy flags and
whether hydration starts remain independently checked. Named stored and
hydrated responses pass through the real API response builder and mobile
HTTP parser/page model. Every successful response, including the matrix, also
checks the real mounted web anchors and MCP text/passage projection.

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
plus asymmetric ID-only and anchor-only plaintext collisions. These are
invariants only: reference output not yet recorded. They check unique actual
web anchors, mobile block identities and MCP passage ownership without replacing
or comparing against invented reference outputs. The original 294 coordinate
mappings, 184 states and 46 output records remain byte-identical. A subsequent
capture can append these seven reference outputs deliberately.

Web saved selections use anchors; mobile block keys use IDs. These namespaces
remain separate. Supplementation never changes publisher or generated identities.
Before adding plaintext or collection content, the reader checks the host's IDs,
container anchors and derived selectable anchors. Derived table-cell anchors
come from `readerAnchorPiecesOf`, which shares `tableCellPieceId` with the actual
renderer. A host in any reserved generated family, or a duplicate in the full
proposed rendered ID/anchor sets, withholds the addition. Successful additions
keep their canonical identities; withheld additions return the exact established
host output, including any preexisting ambiguity. Nothing is renamed or deleted.
The diagnostic is internal and adds no API, MCP or CLI field, persisted marker,
read-failure state or projection-digest fence.

Every recorded collision coordinate compares unchanged MAIN output. Historical
selectors retain their original ownership; the test does not claim uniqueness
for an already ambiguous MAIN output when supplementation is withheld. The seven
invariant-only cells assert canonical uniqueness when supplemented and unchanged
host output when withheld. No recording was regenerated. Host IDs inside reserved
generated families are not produced by any parser in this code, and stored
historical data has not been scanned for them.

Mobile checks cover its actual rendered blocks and separate headnote, without
claiming parity for independently rendered metadata abstracts or summaries.
That established metadata-field difference remains a separate follow-up.
