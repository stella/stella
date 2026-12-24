/**
 * `TValue` with every optional and nullable part present, at every depth. A
 * fixture that satisfies it holds a value for each part, so a new part, however
 * deep, does not compile without one; a list needs an item. Alternatives of a
 * union are not all required: give a fixture one entry per discriminator for
 * those.
 */
export type Filled<TValue> = [NonNullable<TValue>] extends [never]
  ? TValue
  : FilledPresent<NonNullable<TValue>>;

type FilledPresent<TValue> = TValue extends string | number | boolean | bigint
  ? TValue
  : TValue extends readonly (infer TElement)[]
    ? FilledList<Filled<TElement>>
    : { [TKey in keyof TValue]-?: Filled<TValue[TKey]> };

type FilledList<TElement> = readonly [TElement, ...TElement[]];

true satisfies readonly [] extends Filled<string[]> ? never : true;
