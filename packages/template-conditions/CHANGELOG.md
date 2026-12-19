# @stll/template-conditions

## 0.7.2

### Patch Changes

- [#11654](https://github.com/stella/stella/pull/11654) [`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build the ESM entry points and their TypeScript declarations with Bun 1.5.
- Updated dependencies [[`6846584`](https://github.com/stella/stella/commit/6846584e8541b42391a1851afbf77d6b757c6999)]:
  - @stll/conditions@0.4.4

## 0.7.1

### Patch Changes

- [#10191](https://github.com/stella/stella/pull/10191) [`1287a17`](https://github.com/stella/stella/commit/1287a17812c38cb920779c8e0b03eb0ef53437f5) Thanks [@dependabot](https://github.com/apps/dependabot)! - Install tldts 7.6.3, temporal-polyfill 1.0.9 and lucide-react 1.84.0.

## 0.7.0

### Minor Changes

- [#8660](https://github.com/stella/stella/pull/8660) [`2bd32fc`](https://github.com/stella/stella/commit/2bd32fc25f460bde72f255886a4008de8ac18b70) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The root `@stll/template-conditions` entrypoint now exposes
  `evaluateCondition(expression, data, namedConditions?)`. Remove the fourth
  `_resolved` and fifth `_depth` arguments: cycle tracking and the 50-reference
  depth limit are owned by a private evaluation context. This is a breaking 0.7
  release for callers that supplied those arguments; two- and three-argument calls
  retain their behavior.

  Calls that passed the defaults (`new Set()` and `0`) can drop those arguments.
  Consumers that intentionally supplied visited names or a starting depth must
  adapt that logic before upgrading or remain on 0.6.x. There is no replacement
  public recursion-state API.

## 0.6.6

### Patch Changes

- [#8537](https://github.com/stella/stella/pull/8537) [`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Build declarations through the native tsrs API supported by tsdown 0.23.7, resolving the compiler from each package.
- Updated dependencies [[`001c640`](https://github.com/stella/stella/commit/001c640e64cb00e3948bdf68a18a40347c65a40f)]:
  - @stll/conditions@0.4.1

## 0.6.5

### Patch Changes

- [#7924](https://github.com/stella/stella/pull/7924) [`8bcf336`](https://github.com/stella/stella/commit/8bcf336068af58ccb4a28150967aa128e586ba88) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Update compatible runtime dependencies: `@stll/time` 0.4.2, `temporal-polyfill` 1.0.6, `lucide-react` 1.65.0, Tiptap 3.32.1 and the MCP client 2.4.0.

## 0.6.4

### Patch Changes

- [#4842](https://github.com/stella/stella/pull/4842) [`e4508d7`](https://github.com/stella/stella/commit/e4508d714f16141cabf6ecda9c3225c9b45bd432) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the path utility module for shared non-null-object checks.

## 0.6.3

### Patch Changes

- [#4260](https://github.com/stella/stella/pull/4260) [`2f18d44`](https://github.com/stella/stella/commit/2f18d4469fa23cc60ff1dcf98afed70f3748811d) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Tighten condition input handling.

## 0.6.2

### Patch Changes

- [#3855](https://github.com/stella/stella/pull/3855) [`87d7e83`](https://github.com/stella/stella/commit/87d7e83e147338c5450be4e3db0904873c862d16) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow values with type guards instead of type assertions, and give internal CLI helpers names that describe what they hold. `mapEntityStatus` now reads only the codes its mapping declares, so an inherited object key maps to `unknown`.

## 0.6.1

### Patch Changes

- [#3728](https://github.com/stella/stella/pull/3728) [`0d6bd5a`](https://github.com/stella/stella/commit/0d6bd5abf19cf86f71a6dd71ad9c39b3435fd8f1) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Narrow optional values before they reach rendered text and messages. The outline rail no longer draws a tick for a heading whose id matches an object prototype key.

## 0.6.0

### Minor Changes

- [#3567](https://github.com/stella/stella/pull/3567) [`1d05bb6`](https://github.com/stella/stella/commit/1d05bb60cb70b31c97dcf77fe09c3a608d22d14b) Thanks [@jan-kubica](https://github.com/jan-kubica)! - A condition tag may carry the chain of the boolean it names, so a label or AI instructions survive on a field that has no value marker.

## 0.5.4

### Patch Changes

- Updated dependencies [[`79b2d6f`](https://github.com/stella/stella/commit/79b2d6f8aa38df700555a2cdaa796af36c536433)]:
  - @stll/conditions@0.4.0

## 0.5.3

### Patch Changes

- [#3266](https://github.com/stella/stella/pull/3266) [`7178ef2`](https://github.com/stella/stella/commit/7178ef2e2107ccf1b9be73a7ae9eb80b24a54a69) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Preserve negative zero when rendering numeric filter arguments so template markers round-trip without changing their values.

## 0.5.2

### Patch Changes

- [#3183](https://github.com/stella/stella/pull/3183) [`42cc28c`](https://github.com/stella/stella/commit/42cc28c838cd54f29dd4afd1700791f4fad30385) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Export the reserved words of the condition language.

## 0.5.1

### Patch Changes

- [#3141](https://github.com/stella/stella/pull/3141) [`088e15d`](https://github.com/stella/stella/commit/088e15d2cb4c37a1b7f7e5380bbca62ab1704ce2) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Use Temporal for calendar calculations and wall clocks, with a native implementation when available and a bundled fallback otherwise. Preserve serialized timestamps and existing Date-based library interfaces.

## 0.5.0

### Minor Changes

- [#3137](https://github.com/stella/stella/pull/3137) [`63f962b`](https://github.com/stella/stella/commit/63f962b5ae86e0cf6cd6abc3342e68785b0951d5) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The package gains the writer half of the template language. `filtersFromFieldConfig` / `arrayFiltersFromFieldConfig` turn a field's configuration into the filter chain that declares it, over a structural `MarkerFieldConfig` both the api and the editor satisfy, so one mapping serves every surface that configures a field. `renderValueMarker`, `renderForOpener`, `renderConditionTag` and `renderFilterChain` produce the marker text the scanner reads, and `isWritableMarkerText` / `isWritableMarkerLiteral` / `unwritableFilterValues` name the values the grammar has no spelling for (braces, exponent notation).

  Composite field values are gone: `renderComposite` and `PartConfig` are removed, and `DeterministicFieldConfig` no longer carries `parts` or `format`.

  A quoted argument's `\`-escapes are now recognized by the span pattern as well as by the argument scanner, so `label("she said \"yes\"")` is one marker instead of three.

## 0.4.0

### Minor Changes

- [#3101](https://github.com/stella/stella/pull/3101) [`c69d0a1`](https://github.com/stella/stella/commit/c69d0a11b544ac75c7362483428c5a2009676c81) Thanks [@jan-kubica](https://github.com/jan-kubica)! - The template marker grammar is the docxtpl dialect of Jinja: `{{ path | filter(…) }}` value markers whose filter chain carries the field configuration, `{% if %}` / `{% elif %}` / `{% else %}` / `{% endif %}`, `{% for alias in path %}` … `{% endfor %}` with `loop.*` counters, `{%p %}` and `{%tr %}` placement, and `clause()` / `num()` / `ref()` functions. The old `{{#each}}` / `{{#if}}` / `{{@…}}` forms are rejected as `legacy_marker` with the exact replacement named. The CLI catalog follows the tool schemas: composites (`parts`, `format`) leave the agent wire and a maximum constraint is at least 1.

## 0.3.0

### Minor Changes

- [#3055](https://github.com/stella/stella/pull/3055) [`7823e0e`](https://github.com/stella/stella/commit/7823e0e8100e55bfafaf025efc863d3ec8e50c7f) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `detectRowBlockPair` names the row block a table row declares when a `{{#each}}`
  / `{{#if}}` opener prefixes one cell's text and its closer suffixes a later
  cell's text in the same row. Both the fill pipeline and the authoring scorer
  read the placement from this one function, so a row that repeats and a row the
  scorer accepts cannot disagree.

- [#3033](https://github.com/stella/stella/pull/3033) [`291214c`](https://github.com/stella/stella/commit/291214c19072c7373cf9cb056797e1a2ac43f809) Thanks [@jan-kubica](https://github.com/jan-kubica)! - `classifyMarkerDefect` names the authoring mistake behind a `{{...}}` span the grammar rejects — `unknown_directive` for a `{{#...}}` / `{{/...}}` token that is not a directive, `bracket_index` for `{{items[0].name}}` — and `MARKER_DEFECT_KINDS` lists those kinds so a consumer can derive its own codes from them instead of repeating the list. A span `classifyMarker` accepts is never a defect, so the directive grammar stays the only authority on which tokens exist.

## 0.2.2

### Patch Changes

- [#2947](https://github.com/stella/stella/pull/2947) [`6f86823`](https://github.com/stella/stella/commit/6f86823e5e9eb4f2b2a8027a021063b909ca44e3) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Exhaustiveness checks panic instead of returning the unhandled value, and a
  fallback after the assertion counts as returning it.

- [#2952](https://github.com/stella/stella/pull/2952) [`a652d96`](https://github.com/stella/stella/commit/a652d967f17d7f90e94c16e1b2f50904ec4b78b6) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Document why the path walker's record predicate accepts arrays, and cover dotted paths that index one.
- Updated dependencies [[`6f86823`](https://github.com/stella/stella/commit/6f86823e5e9eb4f2b2a8027a021063b909ca44e3)]:
  - @stll/conditions@0.3.1

## 0.2.1

### Patch Changes

- Updated dependencies [[`45b076c`](https://github.com/stella/stella/commit/45b076ca5ea2c97b1534e7ee2493b0272064194b), [`67baa75`](https://github.com/stella/stella/commit/67baa75ca462fdb72ef9709e7dd3c7752a03411f)]:
  - @stll/conditions@0.3.0

## 0.2.0

### Minor Changes

- [#1839](https://github.com/stella/stella/pull/1839) [`3eaa322`](https://github.com/stella/stella/commit/3eaa322e8683cb04ba1d9252cbbad2626835060c) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose canonical directive and date-format values for API and UI consumers.

- [#1859](https://github.com/stella/stella/pull/1859) [`a01e003`](https://github.com/stella/stella/commit/a01e003886a5beaaa2def9632ddd064afd68da9a) Thanks [@jan-kubica](https://github.com/jan-kubica)! - Expose the supported numeric formula function names and their type.

### Patch Changes

- Updated dependencies [[`b4b7cae`](https://github.com/stella/stella/commit/b4b7caedbe543ae3c1ff14e4eec96a27964a1680), [`7e53091`](https://github.com/stella/stella/commit/7e53091060df479830961d7be7948f2bdef739c2)]:
  - @stll/conditions@0.2.0

## 0.1.0

- Initial public release.
