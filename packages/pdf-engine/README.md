# PDF engine

Use Darkline for new PDF work. Extend the shared bindings here when a caller
needs another Darkline operation. Keep all Wasm modules on the same revision.
The API uses the native CLI for rendering and page information. Read text through
the same isolated Darkline Wasm worker in every environment. The published CLI
can substitute ActualText for drawn glyphs, which changes selection offsets.
The reader embeds fonts and character maps. Darkline
uses DejaVu Sans for missing standard-font outlines, preserving the original
font and metrics for glyphs that already have outlines. Page assembly,
previews, raster exports, model labels, metadata, invoices, text markup and
signing use the separate editor module. Only the PDF content editor loads
the larger build with text replacement and its rendering checks.

Run `bash packages/pdf-engine/build.sh` and
`bash packages/pdf-engine/editor/build.sh` to rebuild. Each script lists its
toolchain at the top. With `--check`, the scripts verify source and artifact
checksums without downloading or compiling anything.

The editor assembles pages with Darkline's `EditDoc::set_pages`. Dispatching
through the complete operation enum would link unrelated operations into the
browser worker, so `editor/pages.patch` makes the rotation, crop, stamp, text layer
and metadata helpers public instead. Both bindings turn off the default features
of `reader-ops`, which leaves out native form submission and JPEG
recompression. On upgrades, test duplicate pages, inherited boxes, rotations,
and cleaned scans.

The OCR worker uses Darkline’s invisible text layer after checking for
existing text, encryption and signatures. The patch exposes the upstream
layer writer so the editor can call it directly. The raster export accepts
masked pixels and composites them over white. Image previews use a
separate entry point that preserves JPEG streams, EXIF transforms and alpha
masks. Text and CSV previews share shaping and font subsetting with signature
stamps. Darkline writes the preview pages and embeds their Unicode maps.
The model input writer uses the upstream resource and content helpers to
put labels on all four displayed corners.

Live search returns Darkline text with a PDF user-space rectangle for each
UTF-16 code unit. Detection, overlays and export masks read the same glyph
coordinates. A page with a mismatched text and rectangle count stops the
export before subsequent offsets can shift.

The viewer and search share Darkline's attachment inspector for single-page
portfolios. Keep document name-tree order,
ignore annotation-only files and open each child without the outer password.
New document marks use `darkline-utf16-v2` in the viewer, API validation and
marked downloads. The browser and the isolated PDF worker both use searchPage
on the pinned Wasm reader. Deploy API support before the web client. Historical
marks use the stored offsets only when the page digest and quote match.
On the original file a unique quote can move with the text. Ambiguous
references remain unplaced. Verification ranges use the stored page text
for the same check.

The clipped and switched-off text a page holds comes from the engine's
`hidden_glyphs`, which `without-text.patch` makes reachable.
`Document::hidden_text` lays the same glyphs out and leaves some of them out,
so do not use it to decide what a page hides. The patch also adds a render
without text, which the check for letters a page does not show compares with
the full one, and measures the ink of every glyph with a letter or digit.

Page text comes from the drawn glyphs alone. The patch turns off the engine's
reading of marked-content properties, so text, search, lines and styled pages
agree with each other and with the drawing.

Court readers use Darkline's styled page API. Each Unicode scalar has six
numbers giving font, size and PDF box (x, y, width,
height). The attachment check for court documents covers every file type
and page count. It does not extract the attachment contents.

Metadata scrubbing rewrites reachable objects after replacing Info and
removing catalog XMP. Invoice exports use the same editor to embed the
ISDOC attachment, output intent and XMP. Validate both layouts with and
without attachments using veraPDF's PDF/A-3b profile.

Marked downloads append Darkline text markup and verify the
original byte prefix. Highlight, underline, squiggle and strikeout
appearances use the upstream writer. For signed documents, the
editor checks certification and field locks before appending annotations.

The signing binding uses Darkline’s byte-range reservation for an external
signature. It returns an incremental update and the offset of its reserved
contents. The API can then request the signature and fill that reservation
without giving the editor access to the private key. On upgrades, check the
revision implementation selected by `editor/signing.sh` against upstream
and verify the two signing phases reproduce the same digest.

## Court bundles and Bates numbering

The browser bundle worker uses the content build. It assembles the selected pages
in order, writes the cover and index as PDF text, and links index rows and
bookmarks to the corresponding output pages. Visible stamps and the PDF page
label tree use the same identifiers, counting from the first output page.
Single-document numbering retains the existing page tree and bookmarks.
Both exports rewrite the document after dropping attachment associations and
refuse remaining reachable embedded files. No export modifies a source file.

## Browser content editing

The content editor worker uses the reader and the content build. A text selection must
match one visible, editable Darkline run in both position and text. Darkline
verifies the replacement against the page. Unchanged styling keeps the
original font. Style overrides use standard Helvetica for supported text and embed a matching
Liberation Sans face for additional Latin, Greek and Cyrillic characters. The
worker can install further script fonts on demand. A replacement outside the
displayed page is refused before it changes the document.
Added text is page content, and drawings are PDF annotations. Image indices
belong to one page of one revision. Reopen the edited bytes for the next
preview and read the placements again before targeting another image.

The editor rejects protected files and checks for signatures in earlier
revisions. The viewer keeps edits local until the user saves a new version.

## Browser viewing and redaction

One Darkline worker owns the root and attached PDFs for each viewer.
Darkline supplies page transforms, pixels, line geometry and pointer carets.
The DOM text layer keeps ordinary browser selection and quotation actions.
When resolving a saved quote, use the selection's position on the page to
disambiguate repeated words across reading orders.

Manual masks bind to a SHA-256 digest of the complete file. Anonymized
exports check page content and nested forms before masking, render with
annotations disabled, and rebuild from opaque masked pixels. Keep the
graphics operator allowlist conservative. Verify rotated pages, mixed
content refusals and exported pixels in the anonymized export browser tests.
Dynamic XFA layouts cannot be rendered by this viewer. Keep all XFA forms
out of page assembly, including hybrid forms. Darkline preserves AcroForm
fields during assembly but drops the XFA data.

## Isolated PDF reads

The registry worker uses Darkline to compare visible form values against
their existing printed appearances. It checks nested images and flags
incomplete pages. The library worker checks damaged simple fonts against
their explicit encoding on selected pages. Both operations use disposable
in-memory copies. Never store these copies or serve them as downloads.

Signature tests use fixed uploads in `apps/api/src/tests/fixtures/signed`.
These cover certification levels, field locks and later revisions that
change how a signature appears in the current form. Check the original
byte ranges and CMS digests independently when modifying these cases.
