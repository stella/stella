/**
 * Hermes, the app's JavaScript engine, has no `Array.prototype.toSorted`.
 * Packages the app bundles call it, some while they load, so this adds it
 * where the engine has none. It runs before every module of the bundle
 * (metro.config.cjs), hence as a plain script: no imports, no exports.
 */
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
