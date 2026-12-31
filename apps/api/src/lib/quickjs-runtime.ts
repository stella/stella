import RELEASE_SYNC from "@jitl/quickjs-wasmfile-release-sync";
import {
  newQuickJSWASMModuleFromVariant,
  newVariant,
} from "quickjs-emscripten-core";

import wasmLocation from "#quickjs-release-sync.wasm" with { type: "file" };

const WASM_PAGE_BYTES = 65_536;

/** Pages the engine's build expects its memory to start with. */
const ENGINE_INITIAL_PAGES = 256;

/** The engine's own stack, globals and allocator, beside the script's heap. */
const ENGINE_OVERHEAD_BYTES = 16 * 1024 * 1024;

type OpenQuickJsOptions = {
  /** The heap a script may use. */
  maxMemoryBytes: number;
};

/**
 * Opens one engine instance with one context. The instance's memory has a
 * fixed maximum.
 *
 * The WASM asset is imported explicitly: Bun ships the file beside a bundle,
 * and ordinary Bun runs resolve the same package export from disk. The
 * dependency's `newVariant` hook owns the locator contract, so callers never
 * infer its installed package layout.
 */
export const openQuickJs = async ({ maxMemoryBytes }: OpenQuickJsOptions) => {
  const memory = new WebAssembly.Memory({
    initial: ENGINE_INITIAL_PAGES,
    maximum: Math.ceil(
      (maxMemoryBytes + ENGINE_OVERHEAD_BYTES) / WASM_PAGE_BYTES,
    ),
  });
  const engine = await newQuickJSWASMModuleFromVariant(
    newVariant(RELEASE_SYNC, { wasmLocation, wasmMemory: memory }),
  );
  return { context: engine.newContext(), memory };
};
