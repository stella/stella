/**
 * What Hermes, the app's JavaScript engine, lacks of the language and the
 * app or a package it bundles relies on. Each is added only where the engine
 * falls short. This runs before every module of the bundle
 * (metro.config.cjs), hence as a plain script: no imports, no exports.
 */

// `toSorted` is missing. Packages call it, some while they load.
if (!("toSorted" in Array.prototype)) {
  // oxlint-disable-next-line no-extend-native -- adds a standard method the engine lacks
  Object.defineProperty(Array.prototype, "toSorted", {
    configurable: true,
    value(
      this: ArrayLike<unknown>,
      compare?: (left: unknown, right: unknown) => number,
    ): unknown[] {
      // By length and index: a gap becomes `undefined`, and what is only
      // like an array works too.
      const copy = Array.from({ length: this.length }, (_, at) => this[at]);
      copy.sort(compare);
      return copy;
    },
    writable: true,
  });
}

// The matches of `matchAll` come without their named groups; those of `exec`
// have them.
const keepsNames = Array.from(
  "a".matchAll(/(?<letter>a)/gu),
  ({ groups }) => groups !== undefined,
);
if (keepsNames.includes(false)) {
  // oxlint-disable-next-line no-extend-native -- replaces a standard method the engine gets wrong
  Object.defineProperty(RegExp.prototype, Symbol.matchAll, {
    configurable: true,
    value(this: RegExp, text: string): IterableIterator<RegExpExecArray> {
      // A copy keeps the pattern's own position where it is.
      const pattern = new RegExp(this.source, this.flags);
      pattern.lastIndex = this.lastIndex;
      const matches: RegExpExecArray[] = [];
      let match = pattern.exec(text);
      while (match !== null) {
        matches.push(match);
        if (!pattern.global) {
          break;
        }
        if (match[0] === "") {
          // Past the character, which may take two places.
          const wide =
            (pattern.unicode || pattern.flags.includes("v")) &&
            (text.codePointAt(pattern.lastIndex) ?? 0) > 0xff_ff;
          pattern.lastIndex += wide ? 2 : 1;
        }
        match = pattern.exec(text);
      }
      return matches.values();
    },
    writable: true,
  });
}
