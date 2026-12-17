// Count keyed operations on a real Map. An amortized bound over the entire
// input permits occasional long runs without depending on CPU speed.
export class CountedMap<K, V> extends Map<K, V> {
  #operations = 0;

  // Map(entries) would call the overridden set before private fields exist.
  constructor(entries: Iterable<readonly [K, V]> = []) {
    super();
    for (const [key, value] of entries) {
      super.set(key, value);
    }
  }

  get operations() {
    return this.#operations;
  }

  override get(key: K) {
    this.#operations += 1;
    return super.get(key);
  }

  override has(key: K) {
    this.#operations += 1;
    return super.has(key);
  }

  override set(key: K, value: V) {
    this.#operations += 1;
    return super.set(key, value);
  }

  override delete(key: K) {
    this.#operations += 1;
    return super.delete(key);
  }
}
