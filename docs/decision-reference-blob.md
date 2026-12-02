# Decision reference blobs

`@stll/legal-atlas/reference-blob` owns a versioned single-decision format.
`@stll/decision-reader/reference-blob-coordinates.logic` normalizes reader input,
then consumes `decisionReaderProjection`. The renderer and existing text-piece
helper share that plan. It corrects text-consumer reading order when publisher
headnotes appear after body blocks: legal sentence, abstract, then body. Fulltext
fallback and legal-sentence-only documents are supported. No anchored text is a
typed unavailable result, never scanned-zero coverage.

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
can depend on it. Unknown AST metadata is excluded from coordinate input.

## Compact wire data

Unique strings, identities and spans are interned. Pieces are in shared reading
order and store field, anchor string index and UTF-16 length. Each span is exactly
`[pieceIndex,start,end,quoteStringIndex]`, with nonempty half-open UTF-16 offsets
and its exact raw inline quote. Mentions and lexical tokens reference ordered span
fragments, including cross-piece fragments in document scope. No synthetic
separator is inserted. Quotes support evidence reads without fetching the body;
there are no per-piece, per-token or per-span hashes. Piece-local scope refuses
cross-piece evidence. Document scope can retain a body extraction performed once,
including cross-piece mentions and antecedents; it does not authorize merging
independent publisher fields into that body context. Coverage distinguishes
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
windows are refused, while the same act in distinct windows is representable. The codec does not repeat
profile matching, default precedence or issue-year rules: the producer must obtain
the complete family and actual selection from the owning grammar receipt.
The original printed name is retained unchanged. A single evidence fragment must
match it exactly; multiple fragments must match literal ordered quotes with only
raw whitespace in the gaps. Those are anchored quotes plus owner-supplied
whitespace, not a claim that the coordinate digest hashes outside-anchor separators
or the full rendered name. No NFC, case or label rewrite substitutes for evidence.
`undetermined/date-window-only` explicitly records a missing family receipt, not
a complete candidate record. Printed identity does not assert corpus presence,
hosted anchors, approved recognition or resolution.

Binding records number, alias, title, definition or carry-over evidence, or
separate decision identity component evidence. Definition and carry-over require
an existing compatible antecedent whose full mention and evidence strictly
precede the current mention in shared reading order. Direct evidence may precede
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
uncompressed blob to 16 MiB before JSON parsing. This is not a smaller limit on
the reader's anchored body. Unknown format versions refuse the whole blob.
Malformed known outer coordinates, identities and evidence also refuse it.
Known-format unknown path variants and owner envelope versions or kinds degrade
only their target to instrument-level (or decision-level), with
`path-variant-unknown`. A national owner `malformed` outcome instead produces the
distinct target-local `path-malformed` limitation; it never becomes a newer-variant
claim. This also preserves a later same-version selector as opaque original data
when the older owner reports a schema refusal. Other known targets remain usable.
Unknown selectors are never silently dropped into a narrower path. Creator and
encoder accept only successful known owner wire decodes, refusing both outcomes.

The read result retains exact immutable `originalJson` separately from its typed
read model and target degradations. Opaque future path payloads are not interpreted
or canonicalized as known data. Both read-only unavailable markers are excluded from
the writer schema, and encoding a degraded model refuses it. Consumers must retain
the original wire data rather than destructively rewriting a degraded view.
Known codec-owned canonical data rejects unsupported values, floats, cycles and
accessors with typed results. External storage owns expected blob-hash checks,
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
never be relabeled. This draft changes the shared reading plan but does not enable
reference writes, change schema or queues, or cut over MCP stored-row placement.
