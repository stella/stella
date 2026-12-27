import type { Block } from "./document-ast.js";

/**
 * The line a court prints its case number on, apart from its sentences. Kept
 * out of the parsers' modules: only what draws or reads a decision asks it.
 */
export const isCaseNumberLine = (block: Block): boolean =>
  block.type === "paragraph" && block.role === "case-number";
