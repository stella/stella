/**
 * The Typst compiler WASM imported through Bun's `file` loader. The package's
 * own `./wasm` types describe the module's exports, not the path the loader
 * hands back, so the `#typst-ts-web-compiler.wasm` import resolves its types
 * here.
 */
declare const path: string;
export default path;
