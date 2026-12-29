# @stll/calculations

## 0.1.10

### Patch Changes

- Updated dependencies [[`a275f59`](https://github.com/stella/stella/commit/a275f593fd1ec42e5dd5bad8581cb4cc6d1a4c38)]:
  - @stll/money@0.7.0

## 0.1.9

### Patch Changes

- Updated dependencies [[`4f94d8f`](https://github.com/stella/stella/commit/4f94d8f70dd541f4867bc981452aa8db0be3efa6)]:
  - @stll/money@0.6.0

## 0.1.8

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.
- Updated dependencies [[`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999)]:
  - @stll/money@0.5.1

## 0.1.7

### Patch Changes

- Updated dependencies [[`8a07d4d`](https://github.com/stella/stella/commit/8a07d4dc48ae4dac5bf0836a8a6685c7921f376f)]:
  - @stll/money@0.5.0

## 0.1.6

### Patch Changes

- [#10721](https://github.com/stella/stella/pull/10721) [`d1cee25`](https://github.com/stella/stella/commit/d1cee2551b54df8d152fa6804f9bf8e8269fdcd8) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Handle safe-integer overflow in money column reductions.

## 0.1.5

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.

## 0.1.4

### Patch Changes

- Updated dependencies [[`3978f45`](https://github.com/stella/stella/commit/3978f45cea7b4a37d42882f1be9075ea933d2f39), [`ad81543`](https://github.com/stella/stella/commit/ad81543e9c85c79cc921caa5b72d7ee39cde94c3)]:
  - @stll/money@0.4.0

## 0.1.3

### Patch Changes

- [#6544](https://github.com/stella/stella/pull/6544) [`ebc823d`](https://github.com/stella/stella/commit/ebc823d679dce14f1f408ff24014a1459dab3c79) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Column calculations now report non-finite inputs and overflowing reductions as unsupported instead of returning non-finite results.

## 0.1.2

### Patch Changes

- Updated dependencies [[`b8a1d41`](https://github.com/stella/stella/commit/b8a1d41da558c4c148fd696a714d56621ecb2db3)]:
  - @stll/money@0.3.0

## 0.1.1

### Patch Changes

- [#2947](https://github.com/stella/stella/pull/2947) [`6f86823`](https://github.com/stella/stella/commit/6f86823e5e9eb4f2b2a8027a021063b909ca44e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Exhaustiveness checks panic instead of returning the unhandled value, and a
  fallback after the assertion counts as returning it.
- Updated dependencies [[`dd9e048`](https://github.com/stella/stella/commit/dd9e0482f49ef8bda3a19e6a14f26595d5dd7c83), [`5d79253`](https://github.com/stella/stella/commit/5d79253451d8227af942bf0c4883548977531490)]:
  - @stll/money@0.2.0

## 0.1.0

### Minor Changes

- [#2296](https://github.com/stella/stella/pull/2296) [`cee8359`](https://github.com/stella/stella/commit/cee8359ba613f0d16035765d352cc40121a971b1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish the reusable money, calculation, and workspace presentation packages
  with explicit build and export contracts.

### Patch Changes

- Updated dependencies [[`cee8359`](https://github.com/stella/stella/commit/cee8359ba613f0d16035765d352cc40121a971b1)]:
  - @stll/money@0.1.0
