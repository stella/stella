/* tslint:disable */

/**
 * Edit an existing PDF without reassembling its pages.
 */
export class DocumentEditor {
  free(): void;
  [Symbol.dispose](): void;
  addImage(
    page: number,
    coords: Float64Array | number[],
    id: string,
    name: string,
    bytes: Uint8Array | number[],
  ): void;
  addShape(
    page: number,
    kind: string,
    coords: Float64Array | number[],
    color: Float64Array | number[],
    width: number,
  ): void;
  addTextBox(
    page: number,
    coords: Float64Array | number[],
    value: string,
    size: number,
    bold: boolean,
    italic: boolean,
  ): void;
  annotationsAllowed(): boolean;
  appendEvidence(): Uint8Array;
  appendMarks(): Uint8Array;
  append(): Uint8Array;
  /**
   * The attachment writer supplies the name tree, MIME name and relationship.
   * PDF/A also needs the file date in Params and the catalog's AF array.
   */
  attach(
    name: string,
    bytes: Uint8Array | number[],
    mime: string,
    description: string,
    relationship: string,
    date: string,
  ): void;
  bundleLink(
    page: number,
    coords: Float64Array | number[],
    target: number,
  ): void;
  /**
   * Apply native page/Bates labels in physical output order. The PDF page
   * label tree and visible stamp use the very same generated strings.
   */
  bundleNumbers(
    start: number,
    prefix: string | null | undefined,
    digits: number,
    font: string,
    size: number,
    position: string,
    margin: number,
  ): string[];
  bundleOutline(
    titles: string[],
    pages: Uint32Array | number[],
    groups: string[],
  ): void;
  bundlePageCount(): number;
  /**
   * Fit a whole front-matter label inside its assigned row, including long titles.
   */
  bundleText(
    page: number,
    coords: Float64Array | number[],
    text: string,
    size: number,
    bold: boolean,
    right: boolean,
  ): void;
  canAppend(): boolean;
  certification(): number | undefined;
  evidence(key: string, bytes: Uint8Array | number[]): void;
  invoice(
    title: string,
    lang: string,
    creator: string,
    producer: string,
    date: string,
    xmp: Uint8Array | number[],
    profile: Uint8Array | number[],
  ): Uint8Array;
  /**
   * Boxes are normalized to the displayed page, with the origin at top left.
   */
  layer(page: number, lines: string[], boxes: Float64Array | number[]): void;
  lineInfo(page: number, coords: Float64Array | number[]): string;
  /**
   * Saved text boxes are in PDF user space. Transform both corners to the
   * displayed crop before handing the rectangles to the annotation writer.
   */
  mark(
    page: number,
    style: string,
    boxes: Float64Array | number[],
    color: Float64Array | number[],
    contents?: string | null,
    author?: string | null,
  ): void;
  moveImage(page: number, id: string, coords: Float64Array | number[]): void;
  needsAppearances(): boolean;
  constructor(bytes: Uint8Array | number[], pages?: number | null);
  placedImages(page: number): string;
  prepareForm(): void;
  replaceImage(
    page: number,
    id: string,
    name: string,
    bytes: Uint8Array | number[],
  ): void;
  replaceLine(
    page: number,
    coords: Float64Array | number[],
    value: string,
    size?: number | null,
    face?: string | null,
  ): void;
  saveBundle(): Uint8Array;
  save(): Uint8Array;
  scrub(date: string): Uint8Array;
  signingId(id: Uint8Array | number[]): void;
  stampPage(index: number): Float64Array | undefined;
  /**
   * The caller also checks the raw source for signatures in older revisions.
   */
  readonly protected: boolean;
}

export class PageEditor {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Append an encoded image from the API worker. Placement is page size
   * followed by the six coefficients of the EXIF display transform.
   */
  imagePage(
    width: number,
    height: number,
    grey: boolean,
    jpeg: boolean,
    data: Uint8Array | number[],
    alpha: Uint8Array | number[],
    placement: Float64Array | number[],
  ): void;
  image(
    width: number,
    height: number,
    binary: boolean,
    pixels: Uint8Array | number[],
  ): number;
  page(
    source: number,
    page: number,
    rotation: number,
    crop: Float64Array | number[],
    image: number | null | undefined,
    placement: Float64Array | number[],
  ): void;
  save(): Uint8Array;
}

export class PdfSources {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * Assemble just the visible source pages, keeping the base catalog independent of the inputs.
   */
  bundleDocument(front: number): DocumentEditor;
  /**
   * Displayed dimensions and inherited rotation for a single-page export.
   */
  geometry(source: number, page: number): Float64Array;
  /**
   * Transient model input. Stamp a new page tree, keeping the source untouched.
   */
  labelPages(source: number, labels: string[]): Uint8Array;
  constructor();
  output(): PageEditor;
  pageCount(source: number): number;
  source(bytes: Uint8Array | number[]): number;
}

export class PrintInspection {
  free(): void;
  [Symbol.dispose](): void;
  flattened(): Uint8Array | undefined;
  imagePixels(index: number): number;
  constructor(bytes: Uint8Array | number[]);
  page(index: number): PrintedPage;
  readonly pageCount: number;
}

export class PrintedPage {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * x0, y0, x1, y1 and whether the value is a single selection.
   */
  get boxes(): Float64Array;
  /**
   * x0, y0, x1, y1 and whether the value is a single selection.
   */
  set boxes(value: Float64Array | number[]);
  incomplete: boolean;
  values: string[];
}

export class Properties {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  get author(): string | undefined;
  set author(value: string | null | undefined);
  get created(): string | undefined;
  set created(value: string | null | undefined);
  get creator(): string | undefined;
  set creator(value: string | null | undefined);
  get keywords(): string | undefined;
  set keywords(value: string | null | undefined);
  get language(): string | undefined;
  set language(value: string | null | undefined);
  get modified(): string | undefined;
  set modified(value: string | null | undefined);
  pages: number;
  get producer(): string | undefined;
  set producer(value: string | null | undefined);
  get subject(): string | undefined;
  set subject(value: string | null | undefined);
  get title(): string | undefined;
  set title(value: string | null | undefined);
}

/**
 * Only accepts rendered pixels. The source PDF is never opened by this writer.
 */
export class RasterPdf {
  free(): void;
  [Symbol.dispose](): void;
  append(
    width: number,
    height: number,
    points_w: number,
    points_h: number,
    rgba: Uint8Array | number[],
  ): void;
  finish(): Uint8Array;
  constructor();
}

export class SignatureField {
  free(): void;
  [Symbol.dispose](): void;
  font(
    editor: DocumentEditor,
    resource: string,
    name: string,
    file: Uint8Array | number[],
    cmap: Uint8Array | number[],
    metrics: Float64Array | number[],
    widths: Uint32Array | number[],
  ): void;
  constructor();
  offset(): number;
  reserve(
    editor: DocumentEditor,
    capacity: number,
    date: string,
    reason: string,
    location: string,
  ): Uint8Array;
  stamp(
    editor: DocumentEditor,
    page: number,
    bounds: Float64Array | number[],
    size: Float64Array | number[],
    matrix: Float64Array | number[],
    commands: Uint8Array | number[],
  ): void;
}

/**
 * Text and CSV previews use the application's existing shaping and subsetting.
 * Only generated text commands and trusted subset fonts cross this boundary.
 */
export class TextPdf {
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The following pages share one set of subsets until the next run.
   */
  beginRun(): void;
  font(
    resource: string,
    name: string,
    file: Uint8Array | number[],
    cmap: Uint8Array | number[],
    metrics: Float64Array | number[],
    widths: Uint32Array | number[],
  ): void;
  constructor();
  page(width: number, height: number, commands: Uint8Array | number[]): void;
  save(): Uint8Array;
}

/**
 * Re-read only selected pages using the explicit simple-font encoding.
 * Localize inherited resources so shared fonts and unselected pages are untouched.
 */
export function encodedCopy(
  bytes: Uint8Array | number[],
  pages: Uint32Array | number[],
): Uint8Array | undefined;

export function init_editor_fonts(): void;

export function installContentFont(
  bytes: Uint8Array | number[],
  bold: boolean,
  italic: boolean,
): void;

export function properties(bytes: Uint8Array | number[]): Properties;

export type InitInput =
  RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_documenteditor_free: (a: number, b: number) => void;
  readonly __wbg_get_printedpage_boxes: (a: number, b: number) => void;
  readonly __wbg_get_printedpage_incomplete: (a: number) => number;
  readonly __wbg_get_printedpage_values: (a: number, b: number) => void;
  readonly __wbg_get_properties_author: (a: number, b: number) => void;
  readonly __wbg_get_properties_created: (a: number, b: number) => void;
  readonly __wbg_get_properties_creator: (a: number, b: number) => void;
  readonly __wbg_get_properties_keywords: (a: number, b: number) => void;
  readonly __wbg_get_properties_language: (a: number, b: number) => void;
  readonly __wbg_get_properties_modified: (a: number, b: number) => void;
  readonly __wbg_get_properties_pages: (a: number) => number;
  readonly __wbg_get_properties_producer: (a: number, b: number) => void;
  readonly __wbg_get_properties_subject: (a: number, b: number) => void;
  readonly __wbg_get_properties_title: (a: number, b: number) => void;
  readonly __wbg_pageeditor_free: (a: number, b: number) => void;
  readonly __wbg_pdfsources_free: (a: number, b: number) => void;
  readonly __wbg_printedpage_free: (a: number, b: number) => void;
  readonly __wbg_printinspection_free: (a: number, b: number) => void;
  readonly __wbg_properties_free: (a: number, b: number) => void;
  readonly __wbg_rasterpdf_free: (a: number, b: number) => void;
  readonly __wbg_set_printedpage_boxes: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_printedpage_incomplete: (a: number, b: number) => void;
  readonly __wbg_set_printedpage_values: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_author: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_created: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_creator: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_keywords: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_language: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_modified: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_pages: (a: number, b: number) => void;
  readonly __wbg_set_properties_producer: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_subject: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_properties_title: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_signaturefield_free: (a: number, b: number) => void;
  readonly __wbg_textpdf_free: (a: number, b: number) => void;
  readonly documenteditor_addImage: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
  ) => void;
  readonly documenteditor_addShape: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
  ) => void;
  readonly documenteditor_addTextBox: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
  ) => void;
  readonly documenteditor_annotationsAllowed: (a: number) => number;
  readonly documenteditor_append: (a: number, b: number) => void;
  readonly documenteditor_appendEvidence: (a: number, b: number) => void;
  readonly documenteditor_appendMarks: (a: number, b: number) => void;
  readonly documenteditor_attach: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
    n: number,
  ) => void;
  readonly documenteditor_bundleLink: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ) => void;
  readonly documenteditor_bundleNumbers: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
  ) => void;
  readonly documenteditor_bundleOutline: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
  ) => void;
  readonly documenteditor_bundlePageCount: (a: number, b: number) => void;
  readonly documenteditor_bundleText: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
  ) => void;
  readonly documenteditor_canAppend: (a: number) => number;
  readonly documenteditor_certification: (a: number) => number;
  readonly documenteditor_evidence: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ) => void;
  readonly documenteditor_invoice: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
    n: number,
    o: number,
    p: number,
  ) => void;
  readonly documenteditor_layer: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
  ) => void;
  readonly documenteditor_lineInfo: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly documenteditor_mark: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
  ) => void;
  readonly documenteditor_moveImage: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
  ) => void;
  readonly documenteditor_needsAppearances: (a: number) => number;
  readonly documenteditor_new: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly documenteditor_placedImages: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly documenteditor_prepareForm: (a: number, b: number) => void;
  readonly documenteditor_protected: (a: number) => number;
  readonly documenteditor_replaceImage: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
  ) => void;
  readonly documenteditor_replaceLine: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
  ) => void;
  readonly documenteditor_save: (a: number, b: number) => void;
  readonly documenteditor_saveBundle: (a: number, b: number) => void;
  readonly documenteditor_scrub: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly documenteditor_signingId: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly documenteditor_stampPage: (a: number, b: number, c: number) => void;
  readonly encodedCopy: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly init_editor_fonts: () => void;
  readonly installContentFont: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pageeditor_image: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
  ) => void;
  readonly pageeditor_imagePage: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
  ) => void;
  readonly pageeditor_page: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
  ) => void;
  readonly pageeditor_save: (a: number, b: number) => void;
  readonly pdfsources_bundleDocument: (a: number, b: number, c: number) => void;
  readonly pdfsources_geometry: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly pdfsources_labelPages: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfsources_new: (a: number) => void;
  readonly pdfsources_output: (a: number) => number;
  readonly pdfsources_pageCount: (a: number, b: number, c: number) => void;
  readonly pdfsources_source: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly printinspection_flattened: (a: number, b: number) => void;
  readonly printinspection_imagePixels: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly printinspection_new: (a: number, b: number, c: number) => void;
  readonly printinspection_page: (a: number, b: number, c: number) => void;
  readonly printinspection_pageCount: (a: number) => number;
  readonly properties: (a: number, b: number, c: number) => void;
  readonly rasterpdf_append: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
  ) => void;
  readonly rasterpdf_finish: (a: number, b: number) => void;
  readonly rasterpdf_new: (a: number) => void;
  readonly signaturefield_font: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
    n: number,
    o: number,
  ) => void;
  readonly signaturefield_new: () => number;
  readonly signaturefield_offset: (a: number) => number;
  readonly signaturefield_reserve: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
  ) => void;
  readonly signaturefield_stamp: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
  ) => void;
  readonly textpdf_beginRun: (a: number) => void;
  readonly textpdf_font: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
    n: number,
  ) => void;
  readonly textpdf_new: (a: number) => void;
  readonly textpdf_page: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly textpdf_save: (a: number, b: number) => void;
  readonly __wbindgen_export: (a: number, b: number) => number;
  readonly __wbindgen_export2: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => number;
  readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
  readonly __wbindgen_export4: (a: number) => void;
  readonly __wbindgen_export5: () => number;
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export6: (a: number) => void;
  readonly __wbindgen_export7: (a: number, b: number) => void;
  readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(
  module: { module: SyncInitInput } | SyncInitInput,
): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init(
  module_or_path:
    | { module_or_path: InitInput | Promise<InitInput> }
    | InitInput
    | Promise<InitInput>,
): Promise<InitOutput>;
