/**
 * What Hermes, the app's JavaScript engine, lacks of the language and the
 * app or a package it bundles relies on. Each is added only where the engine
 * falls short. This runs before every module of the bundle
 * (metro.config.cjs), hence as a plain script: no imports, no exports.
 */

/* oxlint-disable no-extend-native -- this file gives the engine the standard methods it lacks */

// `toSorted` is missing. Packages call it, some while they load.
if (!("toSorted" in Array.prototype)) {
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
  // What every built-in iterator inherits: `for of` and the iterator helpers.
  const prototypeOf: (value: object) => object = Object.getPrototypeOf;
  const iteratorPrototype = prototypeOf(prototypeOf([][Symbol.iterator]()));
  Object.defineProperty(RegExp.prototype, Symbol.matchAll, {
    configurable: true,
    value(this: RegExp, input: unknown): unknown {
      const text = String(input);
      // A copy keeps the pattern's own position where it is.
      const pattern = new RegExp(this.source, this.flags);
      pattern.lastIndex = this.lastIndex;
      const isUnicode = pattern.unicode || pattern.flags.includes("v");
      let isDone = false;
      // One match at a time, as the caller asks for it.
      const next = (): IteratorResult<RegExpExecArray, undefined> => {
        const match = isDone ? null : pattern.exec(text);
        if (match === null) {
          isDone = true;
          return { done: true, value: undefined };
        }
        isDone = !pattern.global;
        if (match[0] === "") {
          // Past the character, which may take two places.
          const isWide =
            isUnicode && (text.codePointAt(pattern.lastIndex) ?? 0) > 0xff_ff;
          pattern.lastIndex += isWide ? 2 : 1;
        }
        return { done: false, value: match };
      };
      const matches: unknown = Object.create(iteratorPrototype, {
        next: { value: next },
      });
      return matches;
    },
    writable: true,
  });
}
