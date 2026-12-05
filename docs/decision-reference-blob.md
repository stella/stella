# Decision reference blobs

`@stll/legal-atlas/reference-blob` owns the first public format, version **1**.
Internal draft numbers are not wire versions. This first slice supports
**piece-local extraction only**. It cannot carry document-wide definitions or
carry-over; a producer must not be wired to it for whole decisions. The next PR
adds joined-body extraction and its reversible LF offset map. The scope
discriminator reserves that extension: an unknown scope has a typed whole-blob
outcome today, so a later scope can be added without changing format version 1.

The coordinate adapter and its projection are new, unwired functions. Existing
reader rendering, text-piece functions and their suites remain unchanged. The new
projection uses the existing reader helpers for publisher fields, lifted matter
and fallback coordinates; no current consumer switches to it in this slice.
No anchored text is typed unavailable, never scanned-zero coverage.

`projectReferenceReaderPieces` and the coordinate adapter share
`admitReferenceReaderInput` before parsing or normalization. It bounds source
size and potential piece counts before fallback or supplement arrays are built.
Direct projection returns a typed result, including `oversized` for admission
limits. This reservation is deliberately conservative: raw AST or serialized
entries, fallback paragraphs and every publisher field share the cap, including
fields and fallback text not selected for display. It can refuse an extreme valid
input whose actual anchored output would fit. It is an allocation bound, not an
exact display count; an owner streaming API is a separate reader change.
Bounded malformed serialized AST still follows the owner's fulltext or
legal-sentence fallback behavior.

## Coordinates and verification

`projectDecisionReferenceCoordinates` returns an owned primitive snapshot with
actual piece text, field, anchor ID, canonical decision date and primary-reference
type. It performs no hashing. All property reads, normalization and parsing are
inside a typed result boundary, including malformed objects and throwing getters.
`captureReferenceCoordinateSnapshot` validates and copies a supplied snapshot.

`coordinateSpaceSha256` hashes the ORDERED ANCHORED COORDINATE SPACE: the format
and domain, owned normalizer/display revisions, and exact ordered
`[field,pieceId,text]` triples. This deliberately excludes paragraph separators
outside anchors and reader chrome. It does not claim to bind every rendered
character. Changing piece text, identity, field, order or either revision changes
this digest; changing only an outside-anchor wrapping separator does not.

Creation and verified decoding each privately copy the actual current coordinates
before awaiting one coordinate hash. A digest supplied beside mutable pieces is
never trusted. Known context values are compared directly; there is no second
context hash. Span bounds and exact quote slices use ordinary comparisons after
that single hash, so hash count stays constant as evidence grows. Decoding without
coordinates is explicitly `structural-only` and cannot authorize placement.

Normalizer and coordinate revisions are manually maintained behavior contracts;
their owners must update them when their relevant source closure changes. An
extraction semantic revision plus an exact code fingerprint identifies extraction
behavior without defining a live registration or admission policy. Extraction
context includes the canonical decision date because grammar identity selection
can depend on it. Unknown AST metadata consumes raw-input size, node and depth
capacity because the parser still receives it. It is excluded from the coordinate
digest because metadata that changes no selected anchored text must not change
that coordinate space. Raw admission limits bound input handling; the conservative
piece reservation separately bounds projected-array allocation.

## Compact wire data

Unique strings, identities and spans are interned. Their canonical table order and
all dependent references are normalized by the writer; pieces and occurrences
retain reading order. Pieces are in shared reading
order and store field, anchor string index and UTF-16 length. Each span is exactly
`[pieceIndex,start,end,quoteStringIndex]`, with nonempty half-open UTF-16 offsets
and its exact raw inline quote. Mentions and lexical tokens reference ordered span
fragments within one piece. No synthetic separator is inserted. Quotes support evidence reads without fetching the body;
there are no per-piece, per-token or per-span hashes. Piece-local scope refuses
cross-piece evidence and inherited binding from another piece. Body and metadata
fields remain separate scopes. Document extraction is intentionally absent until
the next PR supplies the joined-body offset map and enforced scope contract. Coverage distinguishes
scanned-zero from unavailable fields.

One mention has atomic targets, each with its own printed identity, owner path,
binding, applied version and token placement. Instrument identity with no path is
an act or other instrument without a provision; namespaces distinguish national,
EU and international identifiers. Decisions retain court, docket and date.
Ambiguous identities retain candidates and evidence; undetermined identities keep
printed evidence and expressible provision paths. A `date-window` identity keeps
the actual printed name and evidence, the owner's complete candidate act family
with citing-date windows, and its actual selected candidate (or no selection).
This basis remains distinct from determined printed identity and from an
applied-version statement. Candidate windows reuse `CitedWindow`: inclusive
`citedFrom`, exclusive `citedUntil`, with either bound optional. The receipt's
`manner` is required: `window` selects a bounded candidate for a known date inside
that window; `default` selects an open-bound candidate for a known date;
`default-undated` selects an open-bound candidate when the decision is undated.
A null manner pairs only with unselected output for an undated family without an
open-bound default. All other manners require an actual selected index. An
undated default is preserved as selected, never silently replaced by unavailable
identity or an applied-version claim. Duplicate act/window tuples and inverted
windows are refused, while the same act in distinct non-overlapping windows is representable.
The usual family has at least two candidates. A single bounded candidate requires
the explicit singleton reason; a single unbounded candidate is refused. Bounded
windows must not overlap, there is at most one open default, and a dated default
cannot be selected while a bounded window contains the decision date. The codec does not repeat
profile matching, default precedence or issue-year rules: the producer must obtain
the complete family and actual selection from the owning grammar receipt.
The original printed name is retained unchanged. A single evidence fragment must
match it exactly; multiple fragments must match literal ordered quotes with only
raw whitespace in the gaps. Anchored verification also inspects the actual source
between fragments; omitted non-whitespace text is a typed mismatch. Cross-piece
fragments refuse in this slice. No NFC, case or label rewrite substitutes for evidence.
`undetermined/date-window-only` explicitly records a missing family receipt, not
a complete candidate record. Printed identity does not assert corpus presence,
hosted anchors, approved recognition or resolution.

Binding records number, alias, title, definition or carry-over evidence, or
separate decision identity component evidence. Definition and carry-over require
an existing compatible antecedent whose full mention and evidence strictly
precede the current mention within the same piece and extraction scope. Direct evidence may precede
or follow a provision chain. Date-window identities retain unavailable inherited
binding until a producer can attest compatible antecedent semantics; they are
never promoted to determined identities by carrying a date-selected act.
Applied-version metadata reuses its API owner:
`not_stated` never becomes the decision date, and `not-extracted` remains distinct.
Explicit dates, amendments and ambiguous statements remain target-local. Range
caps are explicit truncation; uncertified semantic token associations remain
unavailable, and expanded range interiors have no fabricated printed item span.

National paths store `{type:'national',wire:stringIndex}`. The interned string is
exactly the canonical envelope returned by the national owner's
`encodeProvisionSelectionWire`; the blob stores no second selection payload or
version. Every blob reader calls `decodeProvisionSelectionWire`, memoized once per
unique envelope string within that read. Only the owner interprets the envelope's
version, kind, selectors, canonical bytes and size bound. EU paths derive strict
validation from `provisionReferenceSchema` until that owner exposes its own codec.
A known read target keeps this wire index. Consumers dereference it through
`model.strings.at(target.path.wire)` and use the owner decoder to obtain
`ProvisionSelectionData`; the format exposes no second selection retrieval parser.

Wire decoding verifies structure, not target-profile compatibility. Expressible
paths remain available with unresolved identities; a resolver must use the
national owner's `checkProvisionSelection` with the admitted authoritative target
profile before any deep link or projection admission. It must not infer that
profile from the citing decision country. `path-unsupported` marks only a unit or
shape the owner cannot express, retaining printed evidence for a later extraction
revision when owner support grows.

## Reading, writing and evolution

`createDecisionReferenceBlob` accepts known writer input and coordinates.
`encodeDecisionReferenceBlob` returns canonical JSON and its actual UTF-8 blob
SHA-256. Projection/diff digests belong to later consumers. Content identity is
separately tagged `corpus-content` or `served-input`; a served-input digest must
never pretend to be a canonical corpus content hash. Provenance is recorded or
unavailable independently.

`decodeDecisionReferenceBlob` accepts wire bytes or a string, bounding the
uncompressed blob to 16 MiB before JSON parsing. A bounded syntax scan rejects duplicate object members at
every depth before parsing can discard them. Canonical serialization of the raw
model must reproduce the original bytes exactly; alternate key order, whitespace
or escapes are malformed. The decoded known value must also retain those bytes after
imported schema transforms; reading never silently normalizes stored values. This is not a smaller limit on
the reader's anchored body. Unknown format versions refuse the whole blob.
Malformed known outer coordinates, identities and evidence also refuse it. Calendar dates use the shared API-date validator, including real day/month and leap-year validity.
Known-format unknown path variants and owner envelope versions or kinds degrade
only their target to instrument-level (or decision-level), with
`path-variant-unknown`. A national owner `malformed` outcome instead produces the
distinct target-local `path-malformed` limitation; it never becomes a newer-variant
claim. This also preserves a later same-version selector as opaque original data
when the older owner reports a schema refusal. Other known targets remain usable.
Schema-specific array caps apply only at this version's known structural locations; opaque path payloads keep the global byte, node and depth bounds. Known path families must match their reference kinds before selector degradation. Unknown selectors are never silently dropped into a narrower path. Creator and
encoder accept only successful known owner wire decodes, refusing both outcomes.

The read result retains exact immutable `originalJson` separately from its typed
read model and target degradations. Opaque future path payloads are not interpreted
or canonicalized as known data. Both read-only unavailable markers are excluded from
the writer schema, and encoding a degraded model refuses it. Consumers must retain
the original wire data rather than destructively rewriting a degraded view.
Known codec-owned canonical data rejects unsupported values, floats, cycles and
accessors with typed results. The work bound includes structural validation and
a reservation for optional source verification: exact quote lengths and each
unique printed-name evidence interval and its gaps. Creation, encoding and both
reader modes use the same admission bound. Verification consumes the reserved
work rather than adding a reader-only charge. Coordinate hashing remains a
separate bounded stage. Count and cumulative-work preflights run before
schema copying or writer construction. Interned printed names and repeated
evidence are memoized; coordinate text has a separate bound. Construction byte planning is a strict lower bound: interned strings remain byte-exact, while remapped integers and normalized scalars use minimum widths. The final shared canonical gate checks actual UTF-8 bytes before emission. External storage owns expected blob-hash checks,
compression, publication and measured admission.

## Consumer cutover

AST headings and paragraphs use the DOM `anchorId`, which can differ from original
`block.id`. Table cells use `tableCellPieceId(block.id,row,column)`. Publisher fields
use `supplement-*` namespaces and source-offset anchor identities; offsets within
each piece remain local. Runtime projection metadata exposes original block IDs
for an explicit consumer adapter; they are not persisted as a second ID system.

The current MCP body-only projection uses original block IDs and excludes publisher
supplements. It must move through an explicit shared-projection consumer adapter
before using these coordinates. Old body-only digests are incompatible and must
never be relabeled. This slice leaves existing reader behavior unchanged. The dark projection is not
a cutover contract for whole-decision extraction; joined-body scopes and the offset
map require their own PR before any whole-decision producer is wired.
