// parser-output-unchanged: iterative appends preserve order and extrema use the same Math.min and Math.max semantics.
/** Append in iteration order without passing one argument per item. */
export const pushEach = <T>(
  target: T[],
  items: readonly NoInfer<T>[],
): void => {
  // A self-append must stop at the original end of the array.
  for (const item of items === target ? items.slice() : items) {
    target.push(item);
  }
};

/** The smallest value, as `Math.min` gives it: Infinity for none, NaN if any is. */
export const minOf = (values: readonly number[]): number => {
  let least = Infinity;
  for (const value of values) {
    least = Math.min(least, value);
  }
  return least;
};

/** The largest value, as `Math.max` gives it: -Infinity for none, NaN if any is. */
export const maxOf = (values: readonly number[]): number => {
  let most = -Infinity;
  for (const value of values) {
    most = Math.max(most, value);
  }
  return most;
};
