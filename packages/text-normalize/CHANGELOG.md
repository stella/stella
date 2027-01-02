# @stll/text-normalize

## 0.9.3

### Patch Changes

- [#13957](https://github.com/stella/stella/pull/13957) [`fc3a131`](https://github.com/stella/stella/commit/fc3a131d1f4f932a5e8cb3d0f30e344e3202119f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read more letter-spaced Czech, Slovak and Polish ruling words in prose while keeping the printed gaps between words.

- [#14010](https://github.com/stella/stella/pull/14010) [`572e538`](https://github.com/stella/stella/commit/572e538042b625db02d272b4c0db62dacd95b1b5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep words of two and three letters whole in text printed in spaced letters, while initials, abbreviations and list points stay apart.

## 0.9.2

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.

## 0.9.1

### Patch Changes

- [#10875](https://github.com/stella/stella/pull/10875) [`cf16a6f`](https://github.com/stella/stella/commit/cf16a6f65e43b3b5ea9bb3035e0e2c007e5b72f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add a pure-ASCII fast path in `foldSearchMatchTextWithOffsetsAndOptions` to avoid per-code-point NFKD normalization and temporary wrapper allocations.

## 0.9.0

### Minor Changes

- [#10408](https://github.com/stella/stella/pull/10408) [`98d60b7`](https://github.com/stella/stella/commit/98d60b733ff1b652d338db0c4539eafa003f1fc4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `regExpEscape`: it returns the same output as ES2025 `RegExp.escape`, and it also works in engines without that API (Chromium before 136, Firefox before 134, Safari before 18.2), from Chromium 64, Firefox 78 and Safari 11.1, which added the Unicode property escapes it uses. Other modules of the package root use lookbehind, which Safari reads from 16.4.

## 0.8.1

### Patch Changes

- [#10102](https://github.com/stella/stella/pull/10102) [`175277c`](https://github.com/stella/stella/commit/175277c116d03eb0286ad85c8c005bd1b6f307c1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Ship the third-party notices for the Arabic fold tables, the hex color picker and the ref composition helpers.

## 0.8.0

### Minor Changes

- [#8245](https://github.com/stella/stella/pull/8245) [`74bfae6`](https://github.com/stella/stella/commit/74bfae60cecf3be82e6d9554cf3448ef9a3c17eb) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/text-normalize/hungarian-letters` adds `restoreHungarianLetters`, which reads the Latin-1 stand-ins "õ" and "û" (and their capitals) as the Hungarian "ő" and "ű".

## 0.7.0

### Minor Changes

- [#8098](https://github.com/stella/stella/pull/8098) [`c1f546a`](https://github.com/stella/stella/commit/c1f546aff35c2c7e3d97a380642161b0c79799ba) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `@stll/text-normalize` reads letter-spaced text in one place: `collapseLetterSpacing`, `documentWordCounts`, `isLetterSpacedEmphasis`, `letterSpacingJoins`, `letterGapCounts` and `joinWordSeams` are added, and `collapseSpacedLetters` is now that reading with spaces squeezed. A short spaced word beside a spaced word reads as a word, a row of one-letter words a sentence writes stays apart, and a no-break space separates words. `spacedLetterRunRegex` is removed from `@stll/text-normalize`; use `letterSpacingJoins` for the gaps a fold removes.

## 0.6.0

### Minor Changes

- [#7366](https://github.com/stella/stella/pull/7366) [`228b271`](https://github.com/stella/stella/commit/228b271affce5a3f531e0adf036b5e02e3494f97) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `findSearchMatchRanges` and `hasFoldedSearchMatch` take opt-in `matchCase`, `matchDiacritics` and `wholeWords` options. `foldSearchMatchTextWithOptions` and `foldSearchMatchTextWithOffsetsAndOptions` take `matchCase` and `matchDiacritics`. The unary fold helpers and calls without options fold and match as before.

## 0.5.2

### Patch Changes

- [#7462](https://github.com/stella/stella/pull/7462) [`5a7bfa7`](https://github.com/stella/stella/commit/5a7bfa7e45b652a24792c542e43b96dbeb52145b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve numeric superscript index boundaries before search query compatibility folding.

## 0.5.1

### Patch Changes

- [#7103](https://github.com/stella/stella/pull/7103) [`5a279ca`](https://github.com/stella/stella/commit/5a279cac4dcaa80087c6c92f2e621ad124c661d9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Keep every item when the search query folds to an empty key, including items without searchable fields.

## 0.5.0

### Minor Changes

- [#7088](https://github.com/stella/stella/pull/7088) [`0ecb2de`](https://github.com/stella/stella/commit/0ecb2de044bc19abd46d44ac933d0f3c1cd724ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `foldLikePostgresSearch`, `foldLikePostgresSearchWithOffsets` and `findPostgresSearchFoldRanges` at `@stll/text-normalize/postgres-search-fold`: PostgreSQL's `lower(unaccent(...))` reproduced code point for code point, with offsets back into the original text, for highlighting exactly what a server-side `unaccent` match found. `POSTGRES_UNACCENT_RULES` (`@stll/text-normalize/unaccent-rules`) is the extension's full default rule set.

- [#7087](https://github.com/stella/stella/pull/7087) [`15e7031`](https://github.com/stella/stella/commit/15e7031924012f3998e399392d1add7eb603583d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `slugify` with the `ascii` charset transliterates Latin letters instead of dropping them: accented letters lose their marks (`café` is `cafe`), and letters with no decomposition follow the `unaccent()` table (`Łódź` is `lodz`, `Straße` is `strasse`, `Æsir` is `aesir`). Keys minted earlier are not recomputed; a caller that re-derives a stored key must recognise both forms.

## 0.4.0

### Minor Changes

- [#7056](https://github.com/stella/stella/pull/7056) [`c89ddbb`](https://github.com/stella/stella/commit/c89ddbb42c973e447f05dcf0f30c124b7462824b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `createSearchQueryMatcher` and `filterBySearchQuery` at `@stll/text-normalize/search-query-matcher`: the client-side match for user-typed queries. Both sides fold through `foldSearchMatchText`, so case, accents, `ß`/`ł`/`ø`, ligatures and Arabic variants are ignored the same way in every locale.

## 0.3.0

### Minor Changes

- [#6049](https://github.com/stella/stella/pull/6049) [`df74ff6`](https://github.com/stella/stella/commit/df74ff6f4cd3947f948a5d2b227ecb852ae4f24a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose literal substring matching and bounded UTF-16 match ranges for caller-prepared search keys.

  Replace lone surrogates with U+FFFD on both sides before match-key searches, retaining UTF-16 offsets.

### Patch Changes

- [#5099](https://github.com/stella/stella/pull/5099) [`3e92069`](https://github.com/stella/stella/commit/3e92069e5fb6a491f432adc849aef76e993805e7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `stripDiacritics`, `foldToAscii`, and `foldSearchMatchText` keep non-Latin spacing marks such as `ー` and `·` instead of deleting them.

## 0.2.0

### Minor Changes

- [#5538](https://github.com/stella/stella/pull/5538) [`d532682`](https://github.com/stella/stella/commit/d5326822357958276e9fbfae7eabf009a9a3a5e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Centralize Unicode normalization and mark stripping in `@stll/text-normalize` and use the shared behavior in dependent packages.

## 0.1.1

### Patch Changes

- [#4256](https://github.com/stella/stella/pull/4256) [`1ad122e`](https://github.com/stella/stella/commit/1ad122e1f508e9d063755579febf5cb4cd015985) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tighten input handling.

## 0.1.0

### Minor Changes

- [#4034](https://github.com/stella/stella/pull/4034) [`ed157f2`](https://github.com/stella/stella/commit/ed157f2f2f445bdda2575f6cc51ecf922be5057f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - First release.
