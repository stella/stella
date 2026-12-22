// parser-output-unchanged: [case-law-citations] list traversal preserves citation order and numeric bounds.
// parser-output-unchanged: iterable inputs preserve the iteration order of parser arrays.
// parser-output-unchanged: iterative appends preserve order and extrema use the same Math.min and Math.max semantics.
/** Append in iteration order without passing one argument per item. */
export const pushEach = <T>(target: T[], items: Iterable<NoInfer<T>>): void => {
  // An iterator may read the target itself. Finish consuming it before appending.
  let source = items;
  if (items === target || !Array.isArray(items)) {
    source = [...items];
  }
  for (const item of source) {
    target.push(item);
  }
};

/** The smallest value, as `Math.min` gives it: Infinity for none, NaN if any is. */
export const minOf = (values: Iterable<number>): number => {
  let least = Infinity;
  for (const value of values) {
    least = Math.min(least, value);
  }
  return least;
};

/** The largest value, as `Math.max` gives it: -Infinity for none, NaN if any is. */
export const maxOf = (values: Iterable<number>): number => {
  let most = -Infinity;
  for (const value of values) {
    most = Math.max(most, value);
  }
  return most;
};
