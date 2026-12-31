# @stll/agent-input

## 0.9.0

### Minor Changes

- [#13060](https://github.com/stella/stella/pull/13060) [`347d716`](https://github.com/stella/stella/commit/347d71630554b45e97832255d36fd016c2b6a857) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Read a value against its JSON Schema place by place: `propertyAt` says whether a property is named by the schema or only admitted by it, and `itemsAt` gives the schemas of one item of a list. Properties named beside an `allOf` count as named.

### Patch Changes

- [#13172](https://github.com/stella/stella/pull/13172) [`2b57aee`](https://github.com/stella/stella/commit/2b57aee52ffe372f1e5238515e404cfe18966831) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The note that a value was read in another spelling is given for long values too, and shows the part where the two spellings differ.

## 0.8.1

### Patch Changes

- [#12750](https://github.com/stella/stella/pull/12750) [`624d8ec`](https://github.com/stella/stella/commit/624d8ec97a96b2523273c578ca0522a7741de4d0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh the fuzzy matching, time and identifier validation dependencies.

## 0.8.0

### Minor Changes

- [#12651](https://github.com/stella/stella/pull/12651) [`8ec8b7f`](https://github.com/stella/stella/commit/8ec8b7f690746ec373417b7343ab5b60201afcbc) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `wordSchemaRefusal`, `formatRefusalMessage` and `capHintParts`, which word a refused tool argument from the tool's own JSON Schema: which argument was refused, why, and what it accepts.

### Patch Changes

- [#12720](https://github.com/stella/stella/pull/12720) [`577ef0d`](https://github.com/stella/stella/commit/577ef0d5a568d46cfcd27d8f36930254bafe892f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh icon, chat link parsing and fuzzy matching dependencies.

## 0.7.4

### Patch Changes

- [#11927](https://github.com/stella/stella/pull/11927) [`4ae8ffe`](https://github.com/stella/stella/commit/4ae8ffe6785a3617cd80535c3b46c5397940e165) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `normalizeEli` takes an optional `readAddress` reader for work addresses that are neither an ELI nor a URN.

## 0.7.3

### Patch Changes

- [#11849](https://github.com/stella/stella/pull/11849) [`d170022`](https://github.com/stella/stella/commit/d170022e35eed739c2329e67382d6850796e2490) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Parse decimal and grouping separators without allocating arrays of substrings.

## 0.7.2

### Patch Changes

- [#11725](https://github.com/stella/stella/pull/11725) [`c28a4f0`](https://github.com/stella/stella/commit/c28a4f067429c28194b718def0f480ac9b369f2a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Refresh fuzzy search, DOCX processing, link detection and icon dependencies. The UI packages now require @atlaskit/pragmatic-drag-and-drop 4.0.1 or later within version 4.

## 0.7.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.
- Updated dependencies [[`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999)]:
  - @stll/text-normalize@0.9.2
  - @stll/country-codes@0.2.1
  - @stll/template-conditions@0.7.2

## 0.7.0

### Minor Changes

- [#11348](https://github.com/stella/stella/pull/11348) [`ad3d098`](https://github.com/stella/stella/commit/ad3d0989ab73364dcef92a6c1b0ef60dabb11c8a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Every ask now carries `reason`, a closed word from the new `AGENT_INPUT_REFUSAL_REASON` set, and `AgentInputNormalizationIssue` carries it too; `isAgentInputRefusalReason` checks a value read off the wire. `askForFix` requires the reason. Enum values read across word separators, and `normalizeCountry` reads corpus jurisdiction adjectives, locale-tag regions and one-item lists while asking about two countries in one input. A locale tag reads its region only where CLDR has the two agree: the region is the language's home, or the language is the region's main one (`cs-CZ`, `en-GB`); a retired language code asks, and so does a first part that is itself a country's code unless the tag is in tag casing and that country is the language's home (`de-AT`). An input with a negation word never reads as a country. A placeholder in an optional property reads as left out only where the property declares that absence filters nothing, by the `filter` kind or the new `x-stella-absence: "no_filter"` keyword (`AGENT_INPUT_ABSENCE_KEY`); every other one asks, and so does one beside a cursor marked by `normalizeAgentInput`'s new `cursorKeyword`. An empty string in an optional property is an omission, as `null` is. A property that declares the `string-list` kind reads its items by their own schema, as an undeclared list does. `readFlatEntryAsBatch` reads one entry sent beside its batch as a batch of that entry, through `$ref`, `anyOf` and `oneOf`, only on a closed schema, and asks when a sent key names both an argument and an entry field.

## 0.6.4

### Patch Changes

- [#11182](https://github.com/stella/stella/pull/11182) [`339aefb`](https://github.com/stella/stella/commit/339aefb1eeadbe09f2f5f05c696aaace4972363e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `@stll/time` to `0.5.1`.

## 0.6.3

### Patch Changes

- [#10764](https://github.com/stella/stella/pull/10764) [`c76ee80`](https://github.com/stella/stella/commit/c76ee80f42bbf2246cfedb68d8ad58b4fd8abe03) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `@stll/time` to `0.5.0`.

## 0.6.2

### Patch Changes

- [#10486](https://github.com/stella/stella/pull/10486) [`3cafaa7`](https://github.com/stella/stella/commit/3cafaa7febcfe95d027507fe174e9ebd6c70ccb5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Query inputs declare the longest values the API accepts, and the filing id pattern is exported.

## 0.6.1

### Patch Changes

- Updated dependencies [[`98d60b7`](https://github.com/stella/stella/commit/98d60b733ff1b652d338db0c4539eafa003f1fc4)]:
  - @stll/text-normalize@0.9.0

## 0.6.0

### Minor Changes

- [#10101](https://github.com/stella/stella/pull/10101) [`f23e9bb`](https://github.com/stella/stella/commit/f23e9bb48f5b06ae4de99c5bc456af5e5e2638b5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Recognize `COE` as the Council of Europe corpus jurisdiction in country normalization and CLI case-law filters. For a corpus jurisdiction without a region code, `CountryValue.alpha2` and the alpha-2 result of `countryCodeIn` can be `null`.

## 0.5.1

### Patch Changes

- [#8562](https://github.com/stella/stella/pull/8562) [`33ec58c`](https://github.com/stella/stella/commit/33ec58c4131a9fbca812b32dac502913684e6d63) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the shared time dependency to 0.4.3 with Temporal polyfill 1.0.8.

## 0.5.0

### Minor Changes

- [#8898](https://github.com/stella/stella/pull/8898) [`f1d0195`](https://github.com/stella/stella/commit/f1d019508fa4bdcd2160b4f90d555ce0ed99cc10) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `normalizeEli` takes `urnPrefixes`: a work named by a URN under one of them (a publisher without ELIs) is read as that URN, in any case and with surrounding space trimmed, and a citation the caller reads as such a URN is accepted.

## 0.4.5

### Patch Changes

- Updated dependencies [[`2bd32fc`](https://github.com/stella/stella/commit/2bd32fc25f460bde72f255886a4008de8ac18b70)]:
  - @stll/template-conditions@0.7.0

## 0.4.4

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.
- Updated dependencies [[`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f)]:
  - @stll/template-conditions@0.6.6

## 0.4.3

### Patch Changes

- Updated dependencies [[`74bfae6`](https://github.com/stella/stella/commit/74bfae60cecf3be82e6d9554cf3448ef9a3c17eb)]:
  - @stll/text-normalize@0.8.0

## 0.4.2

### Patch Changes

- [#7924](https://github.com/stella/stella/pull/7924) [`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update compatible runtime dependencies: `@stll/time` 0.4.2, `temporal-polyfill` 1.0.6, `lucide-react` 1.65.0, Tiptap 3.32.1 and the MCP client 2.4.0.
- Updated dependencies [[`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88), [`c1f546a`](https://github.com/stella/stella/commit/c1f546aff35c2c7e3d97a380642161b0c79799ba)]:
  - @stll/template-conditions@0.6.5
  - @stll/text-normalize@0.7.0

## 0.4.1

### Patch Changes

- Updated dependencies [[`228b271`](https://github.com/stella/stella/commit/228b271affce5a3f531e0adf036b5e02e3494f97)]:
  - @stll/text-normalize@0.6.0

## 0.4.0

### Minor Changes

- Share JSON Schema optional-value handling through the agent-input package.

## 0.3.0

### Minor Changes

- [#7607](https://github.com/stella/stella/pull/7607) [`34a741f`](https://github.com/stella/stella/commit/34a741fa7878e68f1cf01093d1208719e783df75) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Normalize surrounding whitespace in slug inputs while preserving their lowercase token identity.

## 0.2.2

### Patch Changes

- Updated dependencies [[`0ecb2de`](https://github.com/stella/stella/commit/0ecb2de044bc19abd46d44ac933d0f3c1cd724ef), [`15e7031`](https://github.com/stella/stella/commit/15e7031924012f3998e399392d1add7eb603583d)]:
  - @stll/text-normalize@0.5.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`c89ddbb`](https://github.com/stella/stella/commit/c89ddbb42c973e447f05dcf0f30c124b7462824b)]:
  - @stll/text-normalize@0.4.0

## 0.2.0

### Minor Changes

- [#5894](https://github.com/stella/stella/pull/5894) [`678a9d5`](https://github.com/stella/stella/commit/678a9d5c93cd72ff4d94d0bdb23c159982f710c9) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add strict whole-token numeric parsers for machine input. Reject malformed CLI pagination tokens while preserving localized tool-value normalization.

## 0.1.8

### Patch Changes

- [#6011](https://github.com/stella/stella/pull/6011) [`6f9f7d4`](https://github.com/stella/stella/commit/6f9f7d46bd87eda5bf37efc402e7611f21044633) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update the fuzzy-search dependency to 1.4.0.

## 0.1.7

### Patch Changes

- [#6093](https://github.com/stella/stella/pull/6093) [`0e4c5d2`](https://github.com/stella/stella/commit/0e4c5d2457e5f027e1e986d8c5c96c7ae474c9f5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Closed enum near-miss suggestions count Unicode scalar values, including astral characters.

- [#6284](https://github.com/stella/stella/pull/6284) [`438816f`](https://github.com/stella/stella/commit/438816fdbd3c3e0b1ac8d8211a45feb2ad6109b0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Depends on the published @stll/time release.

## 0.1.6

### Patch Changes

- Updated dependencies [[`df74ff6`](https://github.com/stella/stella/commit/df74ff6f4cd3947f948a5d2b227ecb852ae4f24a), [`3e92069`](https://github.com/stella/stella/commit/3e92069e5fb6a491f432adc849aef76e993805e7)]:
  - @stll/text-normalize@0.3.0

## 0.1.5

### Patch Changes

- Updated dependencies [[`d532682`](https://github.com/stella/stella/commit/d5326822357958276e9fbfae7eabf009a9a3a5e3)]:
  - @stll/text-normalize@0.2.0

## 0.1.4

### Patch Changes

- Updated dependencies [[`c17c9b8`](https://github.com/stella/stella/commit/c17c9b88822a27615a99baa589dd54d66ef4b666), [`9a1473c`](https://github.com/stella/stella/commit/9a1473cba3f3440878fc7bdc9a5c74b148705428)]:
  - @stll/time@0.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [[`6a78bd5`](https://github.com/stella/stella/commit/6a78bd510e807883521924bbaf38afe2be5e84f3)]:
  - @stll/time@0.2.0

## 0.1.2

### Patch Changes

- [#4343](https://github.com/stella/stella/pull/4343) [`d6c8112`](https://github.com/stella/stella/commit/d6c81123f0935108e79ba61e24f6d71fb0222824) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve prototype-named JSON properties during object input normalization.

## 0.1.1

### Patch Changes

- [#4254](https://github.com/stella/stella/pull/4254) [`dbea0b5`](https://github.com/stella/stella/commit/dbea0b56de08fe4a0932f19e52cd711920aceee4) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tighten input handling.

## 0.1.0

### Minor Changes

- [#4034](https://github.com/stella/stella/pull/4034) [`ed157f2`](https://github.com/stella/stella/commit/ed157f2f2f445bdda2575f6cc51ecf922be5057f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - First release.

### Patch Changes

- Updated dependencies [[`ed157f2`](https://github.com/stella/stella/commit/ed157f2f2f445bdda2575f6cc51ecf922be5057f)]:
  - @stll/text-normalize@0.1.0
  - @stll/time@0.1.0
