/** For closed string-keyed maps whose own enumerable keys define the domain. */
export const keysOf = <K extends string>(record: Record<K, unknown>): K[] => {
  const keys: K[] = [];
  for (const key in record) {
    if (Object.hasOwn(record, key)) {
      keys.push(key);
    }
  }
  return keys;
};
