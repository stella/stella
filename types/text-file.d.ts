/**
 * Plain-text assets imported with `with { type: "file" }` (the OCR
 * recognition dictionary). Same contract as `wasm.d.ts`: the import evaluates
 * to a readable path, in the source tree or beside the bundle that ships it.
 */
declare module "*.txt" {
  const path: string;
  export default path;
}
