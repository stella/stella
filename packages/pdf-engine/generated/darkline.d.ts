/* tslint:disable */

export class PdfDocument {
  free(): void;
  [Symbol.dispose](): void;
  height(page: number): number;
  constructor(bytes: Uint8Array, password?: string | null);
  render(page: number, w: number, h: number): Uint8Array;
  text(page: number): string;
  width(page: number): number;
  readonly encrypted: boolean;
  readonly pageCount: number;
}

export function init(): void;

export type InitInput =
  RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
  readonly memory: WebAssembly.Memory;
  readonly __wbg_pdfdocument_free: (a: number, b: number) => void;
  readonly init: () => void;
  readonly pdfdocument_encrypted: (a: number) => number;
  readonly pdfdocument_height: (a: number, b: number, c: number) => void;
  readonly pdfdocument_new: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_pageCount: (a: number) => number;
  readonly pdfdocument_render: (
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
  ) => void;
  readonly pdfdocument_text: (a: number, b: number, c: number) => void;
  readonly pdfdocument_width: (a: number, b: number, c: number) => void;
  readonly __wbindgen_add_to_stack_pointer: (a: number) => number;
  readonly __wbindgen_export: (a: number, b: number) => number;
  readonly __wbindgen_export2: (
    a: number,
    b: number,
    c: number,
    d: number,
  ) => number;
  readonly __wbindgen_export3: (a: number, b: number, c: number) => void;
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
