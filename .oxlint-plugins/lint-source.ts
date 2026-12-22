import {
  type ParsedSource,
  parseSource,
} from "../packages/scripts/src/syntax-tree.ts";

// The engine owns the source object. Share its Oxc parse across readers
// without keeping the tree alive after that object is released.
const parsed = new WeakMap<object, { file: string; source: ParsedSource }>();

export const parseLintSource = (
  file: string,
  sourceCode: { readonly text: string },
) => {
  const cached = parsed.get(sourceCode);
  if (cached?.file === file && cached.source.sourceText === sourceCode.text) {
    return cached.source;
  }
  const source = parseSource(file, sourceCode.text);
  parsed.set(sourceCode, { file, source });
  return source;
};
