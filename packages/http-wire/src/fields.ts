/** Keys that would walk up the prototype chain if written onto an object. */
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type QueryValue = string | string[];
export type QueryRecord = Record<string, QueryValue>;

/**
 * Flat key/value pairs to a record: values pass through untouched and a key
 * sent more than once collects into an array in wire order. Nested key syntax
 * (`a.b`, `a[0]`) is not expanded and nothing is JSON-parsed: a schema that
 * wants structure in a field says so with a transform.
 */
export const collectEntries = <TValue>(
  entries: Iterable<[string, TValue]>,
): Record<string, TValue | TValue[]> => {
  const fields = new Map<string, TValue | TValue[]>();
  for (const [key, value] of entries) {
    if (DANGEROUS_KEYS.has(key)) {
      continue;
    }
    const existing = fields.get(key);
    if (existing === undefined) {
      fields.set(key, value);
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      fields.set(key, [existing, value]);
    }
  }
  return Object.fromEntries(fields);
};

export const parseQuery = (url: URL): QueryRecord =>
  url.search === "" ? {} : collectEntries(url.searchParams.entries());
