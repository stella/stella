# @stll/html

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
