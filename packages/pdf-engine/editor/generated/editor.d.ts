/* tslint:disable */

export class PageEditor {
  private constructor();
  free(): void;
  [Symbol.dispose](): void;
  image(
    width: number,
    height: number,
    binary: boolean,
    pixels: Uint8Array,
  ): number;
  page(
    source: number,
    page: number,
    rotation: number,
    crop: Float64Array,
    image: number | null | undefined,
    placement: Float64Array,
  ): void;
  save(): Uint8Array;
}

export class PdfSources {
  free(): void;
  [Symbol.dispose](): void;
  constructor();
  output(): PageEditor;
  source(bytes: Uint8Array): number;
}

export type InitInput =
  RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_pageeditor_free: (a: number, b: number) => void;
  readonly __wbg_pdfsources_free: (a: number, b: number) => void;
  readonly pageeditor_image: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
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
  readonly pdfsources_new: (a: number) => void;
  readonly pdfsources_output: (a: number) => number;
  readonly pdfsources_source: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => void;
  readonly __wbindgen_export: (a: number) => void;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export2: (a: number, b: number) => number;
  readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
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
