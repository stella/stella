/* tslint:disable */

/**
 * Geometry in displayed page points, measured from the top left.
 */
export class PageLine {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  height: number;
  text: string;
  width: number;
  x: number;
  y: number;
}

export class PdfDocument {
  free(): void;
  [Symbol.dispose](): void;
  canMask(page: number): boolean;
  caret(page: number, x: number, y: number): number;
  height(page: number): number;
  lines(page: number): PageLine[];
  constructor(bytes: Uint8Array | number[], password?: string | null);
  paint(
    page: number,
    w: number,
    h: number,
    annotations: boolean,
    viewport_scale?: number | null,
  ): Uint8Array;
  portfolioFiles(): PortfolioFile[];
  /**
   * The page as `render` draws it, with its text left out.
   */
  renderWithoutText(page: number, w: number, h: number): Uint8Array;
  render(page: number, w: number, h: number): Uint8Array;
  searchPage(page: number): SearchPage;
  styledPage(page: number): StyledPage;
  text(page: number): string;
  transform(page: number): Float64Array;
  viewLines(page: number): ViewLine[];
  width(page: number): number;
  readonly encrypted: boolean;
  readonly hasEmbeddedFiles: boolean;
  readonly hasXfa: boolean;
  readonly pageCount: number;
}

export class PortfolioFile {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  get content(): Uint8Array;
  set content(value: Uint8Array | number[]);
  filename: string;
}

/**
 * Live search uses PDF user space and one rectangle per UTF-16 unit.
 * Keep the text and rectangles together so joining lines cannot shift matches.
 */
export class SearchPage {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  get boxes(): Float32Array;
  set boxes(value: Float32Array | number[]);
  text: string;
}

/**
 * Court readers use printed font changes and raised type to locate footnotes.
 * Use positioned glyphs before the viewer joins words and raised indices.
 */
export class StyledPage {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  /**
   * The numbered glyphs alone, laid out as lines in reading order.
   */
  linesOf(numbers: Uint32Array | number[]): PageLine[];
  fonts: string[];
  get glyphs(): Float32Array;
  set glyphs(value: Float32Array | number[]);
  /**
   * Left, top, right and bottom of each picture the page draws, from the top left.
   */
  get images(): Float32Array;
  /**
   * Left, top, right and bottom of each picture the page draws, from the top left.
   */
  set images(value: Float32Array | number[]);
  /**
   * By character, the share of its box the drawn letter fills; 0 for signs and where the
   * engine has no outline to draw.
   */
  get ink(): Float32Array;
  /**
   * By character, the share of its box the drawn letter fills; 0 for signs and where the
   * engine has no outline to draw.
   */
  set ink(value: Float32Array | number[]);
  /**
   * By character, 1 for text the page holds without drawing it (render mode 3).
   */
  get invisible(): Uint8Array;
  /**
   * By character, 1 for text the page holds without drawing it (render mode 3).
   */
  set invisible(value: Uint8Array | number[]);
  /**
   * By character, the corners of its box in turn, from the top left. A slanted or turned
   * letter fills less than the upright box around it in `glyphs`.
   */
  get quads(): Float32Array;
  /**
   * By character, the corners of its box in turn, from the top left. A slanted or turned
   * letter fills less than the upright box around it in `glyphs`.
   */
  set quads(value: Float32Array | number[]);
  /**
   * By character, the number of the glyph it belongs to, for `linesOf`.
   */
  get sources(): Uint32Array;
  /**
   * By character, the number of the glyph it belongs to, for `linesOf`.
   */
  set sources(value: Uint32Array | number[]);
  text: string;
  /**
   * What the page holds and does not draw, not in `text`.
   */
  withheld: WithheldGlyph[];
}

export class ViewLine {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  angle: number;
  height: number;
  text: string;
  width: number;
  x: number;
  y: number;
}

/**
 * Why the page does not draw a glyph it holds.
 */
export enum Withheld {
  /**
   * Outside the clip.
   */
  Clipped = 0,
  /**
   * A shape is painted over it.
   */
  PaintedOver = 1,
  /**
   * Its layer is off.
   */
  LayerOff = 2,
}

/**
 * A glyph's box in displayed page points, from the top left.
 */
export class WithheldGlyph {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  height: number;
  reason: Withheld;
  /**
   * Its number, for `StyledPage.linesOf`.
   */
  source: number;
  text: string;
  width: number;
  x: number;
  y: number;
}

export function init(): void;

export type InitInput =
  RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_get_pageline_height: (a: number) => number;
  readonly __wbg_get_pageline_text: (a: number, b: number) => void;
  readonly __wbg_get_pageline_width: (a: number) => number;
  readonly __wbg_get_pageline_x: (a: number) => number;
  readonly __wbg_get_pageline_y: (a: number) => number;
  readonly __wbg_get_portfoliofile_content: (a: number, b: number) => void;
  readonly __wbg_get_portfoliofile_filename: (a: number, b: number) => void;
  readonly __wbg_get_searchpage_boxes: (a: number, b: number) => void;
  readonly __wbg_get_searchpage_text: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_fonts: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_glyphs: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_images: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_ink: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_invisible: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_quads: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_sources: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_text: (a: number, b: number) => void;
  readonly __wbg_get_styledpage_withheld: (a: number, b: number) => void;
  readonly __wbg_get_viewline_angle: (a: number) => number;
  readonly __wbg_get_viewline_height: (a: number) => number;
  readonly __wbg_get_viewline_text: (a: number, b: number) => void;
  readonly __wbg_get_viewline_width: (a: number) => number;
  readonly __wbg_get_viewline_x: (a: number) => number;
  readonly __wbg_get_viewline_y: (a: number) => number;
  readonly __wbg_get_withheldglyph_height: (a: number) => number;
  readonly __wbg_get_withheldglyph_reason: (a: number) => number;
  readonly __wbg_get_withheldglyph_source: (a: number) => number;
  readonly __wbg_get_withheldglyph_text: (a: number, b: number) => void;
  readonly __wbg_get_withheldglyph_width: (a: number) => number;
  readonly __wbg_get_withheldglyph_x: (a: number) => number;
  readonly __wbg_get_withheldglyph_y: (a: number) => number;
  readonly __wbg_pageline_free: (a: number, b: number) => void;
  readonly __wbg_pdfdocument_free: (a: number, b: number) => void;
  readonly __wbg_portfoliofile_free: (a: number, b: number) => void;
  readonly __wbg_searchpage_free: (a: number, b: number) => void;
  readonly __wbg_set_pageline_height: (a: number, b: number) => void;
  readonly __wbg_set_pageline_text: (a: number, b: number, c: number) => void;
  readonly __wbg_set_pageline_width: (a: number, b: number) => void;
  readonly __wbg_set_pageline_x: (a: number, b: number) => void;
  readonly __wbg_set_pageline_y: (a: number, b: number) => void;
  readonly __wbg_set_portfoliofile_content: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_portfoliofile_filename: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_searchpage_boxes: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_searchpage_text: (a: number, b: number, c: number) => void;
  readonly __wbg_set_styledpage_fonts: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_glyphs: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_images: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_ink: (a: number, b: number, c: number) => void;
  readonly __wbg_set_styledpage_invisible: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_quads: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_sources: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_styledpage_text: (a: number, b: number, c: number) => void;
  readonly __wbg_set_styledpage_withheld: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_viewline_angle: (a: number, b: number) => void;
  readonly __wbg_set_viewline_height: (a: number, b: number) => void;
  readonly __wbg_set_viewline_text: (a: number, b: number, c: number) => void;
  readonly __wbg_set_viewline_width: (a: number, b: number) => void;
  readonly __wbg_set_viewline_x: (a: number, b: number) => void;
  readonly __wbg_set_viewline_y: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_height: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_reason: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_source: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_text: (
    a: number,
    b: number,
    c: number,
  ) => void;
  readonly __wbg_set_withheldglyph_width: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_x: (a: number, b: number) => void;
  readonly __wbg_set_withheldglyph_y: (a: number, b: number) => void;
  readonly __wbg_styledpage_free: (a: number, b: number) => void;
  readonly __wbg_viewline_free: (a: number, b: number) => void;
  readonly __wbg_withheldglyph_free: (a: number, b: number) => void;
  readonly init: () => void;
  readonly pdfdocument_canMask: (a: number, b: number, c: number) => void;
  readonly pdfdocument_caret: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_encrypted: (a: number) => number;
  readonly pdfdocument_hasEmbeddedFiles: (a: number, b: number) => void;
  readonly pdfdocument_hasXfa: (a: number, b: number) => void;
  readonly pdfdocument_height: (a: number, b: number, c: number) => void;
  readonly pdfdocument_lines: (a: number, b: number, c: number) => void;
  readonly pdfdocument_new: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_pageCount: (a: number) => number;
  readonly pdfdocument_paint: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
  ) => void;
  readonly pdfdocument_portfolioFiles: (a: number, b: number) => void;
  readonly pdfdocument_render: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_renderWithoutText: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_searchPage: (a: number, b: number, c: number) => void;
  readonly pdfdocument_styledPage: (a: number, b: number, c: number) => void;
  readonly pdfdocument_text: (a: number, b: number, c: number) => void;
  readonly pdfdocument_transform: (a: number, b: number, c: number) => void;
  readonly pdfdocument_viewLines: (a: number, b: number, c: number) => void;
  readonly pdfdocument_width: (a: number, b: number, c: number) => void;
  readonly styledpage_linesOf: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly __wbindgen_export: (a: number, b: number) => number;
  readonly __wbindgen_export2: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => number;
  readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
  readonly __wbindgen_externrefs: WebAssembly.Table;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export4: (a: number, b: number) => void;
  readonly __wbindgen_export5: (a: number) => void;
  readonly __wbindgen_export6: () => number;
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
