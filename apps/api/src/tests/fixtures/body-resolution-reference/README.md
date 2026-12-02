This synthetic behavior snapshot records 234 configured coordinates: a
216-cell matrix and 18 named regressions. The 124 normalized reference states
are stored once; the cells map to those states and 19 distinct output records.
The 108 configured redacted matrix coordinates represent six source/collection
controls and 102 normalized duplicates, rather than 108 independent body inputs.
Every coordinate also retains its full input fingerprint, including pointer
variants that intentionally share one reference behavior.

Snapshot SHA-256: `68560cfcec026b0b528d569009ef4e181b7dfe3d65d94d0edfcb02f235404337`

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
hydrated responses also pass through the real API response builder and mobile
HTTP parser/page model.

Update this snapshot deliberately only alongside a visible-content behavior
change and its reason in the same PR. Do not refresh it for unrelated source
changes or to make a failing compatibility assertion pass.
