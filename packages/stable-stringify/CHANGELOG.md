# @stll/stable-stringify

## 0.2.3

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.2.2

### Patch Changes

- [#5529](https://github.com/stella/stella/pull/5529) [`281be96`](https://github.com/stella/stella/commit/281be96c485b45905f5b4647a7aa9d5fad5adab9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Serialize repeated non-circular references in full; only true cycles use the cycle marker.

## 0.2.1

### Patch Changes

- [#3728](https://github.com/stella/stella/pull/3728) [`0d6bd5a`](https://github.com/stella/stella/commit/0d6bd5abf19cf86f71a6dd71ad9c39b3435fd8f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow optional values before they reach rendered text and messages. The outline rail no longer draws a tick for a heading whose id matches an object prototype key.

## 0.2.0

### Minor Changes

- [#2966](https://github.com/stella/stella/pull/2966) [`b65402c`](https://github.com/stella/stella/commit/b65402c1275643db5739fdfaab6156fe5e7524f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - First release. `stableStringify` gives JSON-shaped values a deterministic string form for fingerprints and cache keys: keys sort in UTF-16 code-unit order, so the output is identical across runtimes and locales. `StableStringifyInput` states the input contract, keeping a `Date`, `Map`, or `Set` — each of which would serialize as `{}` and collide — a compile error at the call site.
