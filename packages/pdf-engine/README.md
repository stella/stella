# PDF engine

Use Darkline for new PDF work. Extend the shared bindings here when a caller
needs another Darkline operation. Keep the native CLI and both Wasm modules
on the same revision. The reader embeds fonts and character maps. Page
assembly, image and text previews, raster-only exports, model labels and
metadata inspection use the separate editor module.

Run `bash packages/pdf-engine/build.sh` and
`bash packages/pdf-engine/editor/build.sh` to rebuild. Each script lists its
toolchain at the top. With `--check`, the scripts verify source and artifact
checksums without downloading or compiling anything.

The editor patch exposes Darkline's existing SetPages implementation as a
function. Dispatching through the complete operation enum would link unrelated
operations into the browser worker. On upgrades, compare the function with
the upstream operation and test duplicate pages, inherited boxes, rotations,
and cleaned scans. The Wasm patch also omits native form submission and the
unused JPEG recompression and greyscale conversion operations.

The OCR worker uses Darkline’s invisible text layer after checking for
existing text, encryption and signatures. The patch exposes the upstream
layer writer so the editor can call it directly. The raster export accepts
masked pixels and composites them over white. Image previews use a
separate entry point that preserves JPEG streams, EXIF transforms and alpha
masks. Text and CSV previews share shaping and font subsetting with signature
stamps. Darkline writes the preview pages and embeds their Unicode maps.
The model input writer uses the upstream resource and content helpers to
put labels on all four displayed corners.

## Removing the remaining dependencies

- **Saved text ranges.** A UTF-16 position is meaningful only in the page
  string used when it was saved. Keep the unversioned placement rules and the
  LibPDF v1 reader until old ranges can be resolved against their original
  page text. A new version needs identical extraction and glyph placement in
  the browser and API. Verify placement on both versions of the same file.
- **Web viewing and anonymization.** The viewer uses PDF.js for selections,
  cancellation, password prompts, portfolio pages and XFA detection. The
  anonymized export also inspects drawing operations and refuses unsupported
  content. A replacement must retain those refusals and demonstrate that
  exported pages contain no recoverable source text or unmasked pixels.
- **Structured records.** Printed forms need field values, annotations and
  image-resource counts. Court parsers use font, span and footnote geometry.
  Compare parsed records and paragraph boundaries before changing these
  extractors. Plain text does not carry this information.
- **Writing.** Replace the remaining LibPDF writers operation by operation.
  Check marked copies and invoice conformance. For metadata removal, check the
  rewritten bytes as well as the visible properties.
- **Signatures.** Keep the signature policy at every write boundary. A
  replacement needs to preserve existing signed revisions and support the
  timestamp and archival validation workflows.
