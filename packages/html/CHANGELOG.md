# @stll/html

## 0.6.0

### Minor Changes

- [#13805](https://github.com/stella/stella/pull/13805) [`05cb85b`](https://github.com/stella/stella/commit/05cb85b9cd6671fa1f2ea8f5b6623dd57655e3d0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `ELEMENT_NAMES` from `@stll/html/stray-marks`: every element name the tag checks know.

## 0.5.0

### Minor Changes

- [#13779](https://github.com/stella/stella/pull/13779) [`f597cd1`](https://github.com/stella/stella/commit/f597cd17db2099068f1a18f8cb5e4369cc3fe083) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `isHtmlTagAt` and `hasHtmlTags` from `@stll/html/stray-marks`: whether a `<` opens a real tag, and whether a text holds any element.

## 0.4.0

### Minor Changes

- [#13105](https://github.com/stella/stella/pull/13105) [`3dc88ff`](https://github.com/stella/stella/commit/3dc88ff40a71516fa55f829c5a47867e163b3886) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Allow callers of `escapeMarks` to choose how stray marks are replaced while preserving the default escaping behavior.

## 0.3.0

### Minor Changes

- [#11710](https://github.com/stella/stella/pull/11710) [`9d6ff6a`](https://github.com/stella/stella/commit/9d6ff6aa6544315a0761a2123c57bb3d90f61bad) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Adds `@stll/html/stray-marks`: `escapeMarks` escapes a `<` that opens no tag, so the text after it is kept. Adds `loadWithNodeLimit` to `@stll/html/bounded`: it loads HTML up to a number of DOM nodes, with the options of the HTML parser only.

## 0.2.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.2.0

### Minor Changes

- [#11556](https://github.com/stella/stella/pull/11556) [`d77bdd3`](https://github.com/stella/stella/commit/d77bdd35b71bb6e0eb0fb3fe072c4ceb8547d087) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `loadWithAllocationBudget(html, maxDomAllocations)` returns a `Result`: the document, or `HtmlAllocationBudgetExceeded` when the markup builds more DOM than the budget allows, or `HtmlParseFailed`. The `reject` callback is gone.

## 0.1.3

### Patch Changes

- [#10842](https://github.com/stella/stella/pull/10842) [`638631c`](https://github.com/stella/stella/commit/638631cb7e690267a40085e63a2a79c8e327428f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Reduce per-node allocations in HTML serialization and selector option handling.

## 0.1.2

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the HTML parser and tree adapter to parse5 8 with domhandler 6.

## 0.1.1

### Patch Changes

- [#7924](https://github.com/stella/stella/pull/7924) [`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use the `domhandler` 5 that parse5's htmlparser2 tree adapter and Cheerio build their trees with, so the exported node types, guards and constructors describe the nodes `load` returns.

## 0.1.0

### Minor Changes

- [#7418](https://github.com/stella/stella/pull/7418) [`68eeb7e`](https://github.com/stella/stella/commit/68eeb7e7dadeeca9efdd6458472a6a3b9187e173) Thanks [@jan-kubica](https://github.com/jan-kubica)! - First release: `load` parses HTML strings with parse5 and returns a Cheerio document without Cheerio's byte decoders or HTTP client; the root entry also carries the Cheerio types and `@stll/html/nodes` the DOM types and predicates, `@stll/html/bounded` limits allocations while loading, and `@stll/html/email` owns the scripting-disabled mode for email previews.
