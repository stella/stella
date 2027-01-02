# @stll/anonymize-chat

## 0.10.1

### Patch Changes

- Updated dependencies [[`fc3a131`](https://github.com/stella/stella/commit/fc3a131d1f4f932a5e8cb3d0f30e344e3202119f), [`572e538`](https://github.com/stella/stella/commit/572e538042b625db02d272b4c0db62dacd95b1b5)]:
  - @stll/text-normalize@0.9.3

## 0.10.0

### Minor Changes

- [#13235](https://github.com/stella/stella/pull/13235) [`daa7cda`](https://github.com/stella/stella/commit/daa7cda4ce422345b3dc92c34bf9fe9716a7583a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `anonymization_limit_reached` transport error code for a chat that holds as many values as it can keep anonymous.

## 0.9.0

### Minor Changes

- [#12823](https://github.com/stella/stella/pull/12823) [`044ad3e`](https://github.com/stella/stella/commit/044ad3ef0cfc945ea43266ab076523ef9941c91d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use @stll/anonymize-wasm 5.0.1 and redact numbers under its new "reference number" label: Czech and Slovak contract, order, invoice, project and payment numbers, and codes with a year in them, such as `INV-2024-0042`, in any language.

### Patch Changes

- [#12851](https://github.com/stella/stella/pull/12851) [`552e4f9`](https://github.com/stella/stella/commit/552e4f9f1c14bfe327a1b49b23383ab6862c2914) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Derive the shared fields of chat redaction results from the anonymization SDK. Keep per-occurrence pairs specific to chat.

## 0.8.0

### Minor Changes

- [#12517](https://github.com/stella/stella/pull/12517) [`3c1eabd`](https://github.com/stella/stella/commit/3c1eabd91add0a00a5ad686dbd21eea9e47dcd14) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add `@stll/anonymize-chat/listed-terms`: `createListedTermFinder` returns a function that finds the passages of a document's text that listed terms cover, inflected forms included.

## 0.7.0

### Minor Changes

- [#12395](https://github.com/stella/stella/pull/12395) [`7c4e900`](https://github.com/stella/stella/commit/7c4e90091cf8b25f8988dc546e323b4b00211b98) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export `ChatAnonEntityLabel`, `GENERIC_CHAT_ANON_ENTITY_LABEL` and `toChatAnonEntityLabel`; `runChatAnonPipeline` reads each listed term's label through it.

## 0.6.0

### Minor Changes

- [#12079](https://github.com/stella/stella/pull/12079) [`463768b`](https://github.com/stella/stella/commit/463768b2d237ad75ebc660adac80b3c89f7c5fcf) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose document text preparation and matching with original character offsets across whitespace and Unicode differences.

## 0.5.1

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.
- Updated dependencies [[`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999)]:
  - @stll/text-normalize@0.9.2

## 0.5.0

### Minor Changes

- [#11262](https://github.com/stella/stella/pull/11262) [`86717d6`](https://github.com/stella/stella/commit/86717d63502c8c10adb8b96212eccf7672c9a901) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Every refusal at the anonymized boundary has its own code, and `CHAT_TRANSPORT_ERROR_OFFERS_RAW_SEND` says which ones a client may offer to send without anonymization; this replaces `createThirdPartyBoundaryRefusalPayload`, `isThirdPartyBoundaryRefusalPayload` and `isThirdPartyBoundaryRefusalError`, removed from `@stll/anonymize-chat` in this release.

- [#11308](https://github.com/stella/stella/pull/11308) [`0720898`](https://github.com/stella/stella/commit/07208989af241809b1af11c1af3be7cf8b53b1a0) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `CHAT_TRANSPORT_ERROR_CODE` names an attachment an earlier message holds (`earlierAttachmentRefusal`) and a connector's tool whose name anonymizing would change (`connectorToolNameRefusal`); both may be sent without anonymization.

### Patch Changes

- [#11309](https://github.com/stella/stella/pull/11309) [`42b4143`](https://github.com/stella/stella/commit/42b41438df6e1b3f99adb7c342d005fac3918b2e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `@stll/anonymize-wasm` to `4.1.0`.

## 0.4.1

### Patch Changes

- [#11124](https://github.com/stella/stella/pull/11124) [`ce1149a`](https://github.com/stella/stella/commit/ce1149ad1124949b0141aae782ca0e084eb3c5ef) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `valibot` to `1.6.0`, `lucide-react` to `1.89.0` and `use-intl` to `4.16.1`.

## 0.4.0

### Minor Changes

- [#11019](https://github.com/stella/stella/pull/11019) [`86b9bc7`](https://github.com/stella/stella/commit/86b9bc7f8499110fe5fc0ce39e1fff02d2047f59) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose `@stll/anonymize-chat/transport-error` as a leaf subpath exporting `CHAT_TRANSPORT_ERROR_CODE`, `CHAT_TRANSPORT_ERROR_CODES`, and `ChatTransportErrorCode`.

## 0.3.5

### Patch Changes

- [#10872](https://github.com/stella/stella/pull/10872) [`8e6b7a1`](https://github.com/stella/stella/commit/8e6b7a1bc486e732be7bd098f1132f9619f15de7) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Index resolved entities by original text and normalized label during chat anonymization result assembly and exclusion reversion.

## 0.3.4

### Patch Changes

- Updated dependencies [[`cf16a6f`](https://github.com/stella/stella/commit/cf16a6f65e43b3b5ea9bb3035e0e2c007e5b72f5)]:
  - @stll/text-normalize@0.9.1

## 0.3.3

### Patch Changes

- Updated dependencies [[`98d60b7`](https://github.com/stella/stella/commit/98d60b733ff1b652d338db0c4539eafa003f1fc4)]:
  - @stll/text-normalize@0.9.0

## 0.3.2

### Patch Changes

- Updated dependencies [[`175277c`](https://github.com/stella/stella/commit/175277c116d03eb0286ad85c8c005bd1b6f307c1)]:
  - @stll/text-normalize@0.8.1

## 0.3.1

### Patch Changes

- [#9269](https://github.com/stella/stella/pull/9269) [`8c07fd2`](https://github.com/stella/stella/commit/8c07fd2a8dd29cde31821d6883e8dc14ead514c8) Thanks [@dependabot](https://github.com/apps/dependabot)! - Run on version 4.0.0 of `@stll/anonymize-wasm`.

## 0.3.0

### Minor Changes

- [#8719](https://github.com/stella/stella/pull/8719) [`f11651f`](https://github.com/stella/stella/commit/f11651fbfa5e2ac1696b0c8893d7c5e8a8ee6f3e) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Add the `local_run_anonymized_refusal` transport code for an anonymized send to a turn on the member's computer, and `isChatTransportErrorCode`. Every transport refusal code now reads as one the member can send past without anonymization.

## 0.2.9

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.

## 0.2.8

### Patch Changes

- Updated dependencies [[`74bfae6`](https://github.com/stella/stella/commit/74bfae60cecf3be82e6d9554cf3448ef9a3c17eb)]:
  - @stll/text-normalize@0.8.0

## 0.2.7

### Patch Changes

- Updated dependencies [[`c1f546a`](https://github.com/stella/stella/commit/c1f546aff35c2c7e3d97a380642161b0c79799ba)]:
  - @stll/text-normalize@0.7.0

## 0.2.6

### Patch Changes

- Updated dependencies [[`228b271`](https://github.com/stella/stella/commit/228b271affce5a3f531e0adf036b5e02e3494f97)]:
  - @stll/text-normalize@0.6.0

## 0.2.5

### Patch Changes

- Updated dependencies [[`5a7bfa7`](https://github.com/stella/stella/commit/5a7bfa7e45b652a24792c542e43b96dbeb52145b)]:
  - @stll/text-normalize@0.5.2

## 0.2.4

### Patch Changes

- Updated dependencies [[`5a279ca`](https://github.com/stella/stella/commit/5a279cac4dcaa80087c6c92f2e621ad124c661d9)]:
  - @stll/text-normalize@0.5.1

## 0.2.3

### Patch Changes

- Updated dependencies [[`0ecb2de`](https://github.com/stella/stella/commit/0ecb2de044bc19abd46d44ac933d0f3c1cd724ef), [`15e7031`](https://github.com/stella/stella/commit/15e7031924012f3998e399392d1add7eb603583d)]:
  - @stll/text-normalize@0.5.0

## 0.2.2

### Patch Changes

- Updated dependencies [[`c89ddbb`](https://github.com/stella/stella/commit/c89ddbb42c973e447f05dcf0f30c124b7462824b)]:
  - @stll/text-normalize@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [[`df74ff6`](https://github.com/stella/stella/commit/df74ff6f4cd3947f948a5d2b227ecb852ae4f24a), [`3e92069`](https://github.com/stella/stella/commit/3e92069e5fb6a491f432adc849aef76e993805e7)]:
  - @stll/text-normalize@0.3.0

## 0.2.0

### Minor Changes

- [#5538](https://github.com/stella/stella/pull/5538) [`d532682`](https://github.com/stella/stella/commit/d5326822357958276e9fbfae7eabf009a9a3a5e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Centralize Unicode normalization and mark stripping in `@stll/text-normalize` and use the shared behavior in dependent packages.

### Patch Changes

- Updated dependencies [[`d532682`](https://github.com/stella/stella/commit/d5326822357958276e9fbfae7eabf009a9a3a5e3)]:
  - @stll/text-normalize@0.2.0

## 0.1.8

### Patch Changes

- [#4912](https://github.com/stella/stella/pull/4912) [`ada25c9`](https://github.com/stella/stella/commit/ada25c9cb4373464bc37a2ab973d9bcb4efd6216) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update `@stll/anonymize-wasm` to 3.0.7.

## 0.1.7

### Patch Changes

- [#4785](https://github.com/stella/stella/pull/4785) [`26371e6`](https://github.com/stella/stella/commit/26371e6d32facb5ca5ac06a69a3a6fbf9ea5d091) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use `@stll/anonymize-wasm` 3.0.6.

## 0.1.6

### Patch Changes

- [#4472](https://github.com/stella/stella/pull/4472) [`589904e`](https://github.com/stella/stella/commit/589904e42e498fc38468d271e5c4f7f4957e70ec) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update @stll/anonymize-wasm to 3.0.4.

## 0.1.5

### Patch Changes

- [#4420](https://github.com/stella/stella/pull/4420) [`bbfe144`](https://github.com/stella/stella/commit/bbfe1443266768f70eee1a22ec3b77caf775c252) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update @stll/anonymize-wasm to 3.0.3.

## 0.1.4

### Patch Changes

- [#3733](https://github.com/stella/stella/pull/3733) [`baf3942`](https://github.com/stella/stella/commit/baf3942ca885c16b7b9542f3cc2fb8b1e8a15f84) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Invalid input now raises a tagged error (`ChatAnonInputLimitError` in anonymize-chat) or a `Panic` (resource calendar) instead of a native `RangeError` or `TypeError`.

## 0.1.3

### Patch Changes

- [#3418](https://github.com/stella/stella/pull/3418) [`aa29443`](https://github.com/stella/stella/commit/aa294433bd3b0880f991a9abe1598d4fc50bf7aa) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the exclusion comparison key so document exports use the same normalization as the anonymization pipeline.

  Update the anonymization runtime to 3.0.1 to preserve source byte offsets when resolving entities with normalized whitespace.

## 0.1.2

### Patch Changes

- [#2539](https://github.com/stella/stella/pull/2539) [`9d34a6e`](https://github.com/stella/stella/commit/9d34a6e56cb1a68a38feee175a7540b877e5b4f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Align chat name-corpus locale hints with the anonymization runtime's supported language contract, including regional Portuguese normalization and all-language fallback for unsupported locales.

## 0.1.1

### Patch Changes

- [#2372](https://github.com/stella/stella/pull/2372) [`425b628`](https://github.com/stella/stella/commit/425b6285ee00f22cebcb5635f4433dcb1938d841) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use canonical Valibot guards and discard unmodeled registry and OAuth response fields.

## 0.1.0

### Minor Changes

- [#2343](https://github.com/stella/stella/pull/2343) [`7434f4c`](https://github.com/stella/stella/commit/7434f4ca59ed432548d1e96d28c8965b6bd2a130) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Publish the provider-neutral model catalogue and placeholder-safe reversible
  anonymization pipeline as supported packages. Add exact sensitive-value inputs
  to the anonymization pipeline so callers can protect identifiers in the same
  redaction allocation as detected entities, and expose placeholder scanning so
  hosts can reject unknown response tokens before restoration.
