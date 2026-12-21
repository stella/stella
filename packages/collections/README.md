# @stll/collections

A call with one argument per item can exceed the JavaScript engine’s argument limit. These helpers iterate over the array instead.

- `pushEach(target, items)` appends the items in order. Passing the same array twice duplicates its original contents once.
- `minOf(values)` and `maxOf(values)` preserve the behavior of `Math.min` and `Math.max` for empty arrays, signed zero and `NaN`.

## License

Apache-2.0
