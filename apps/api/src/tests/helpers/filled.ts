/**
 * `TValue` with every optional and nullable part present, at every depth. A
 * fixture that satisfies it holds a value for each part, so a new part, however
 * deep, does not compile without one; a list needs an item, and a record with
 * open keys comes from `filledRecord`. Alternatives of a union are not all
 * required: give a fixture one entry per discriminator for those.
 */
export type Filled<TValue> = [NonNullable<TValue>] extends [never]
  ? TValue
  : FilledPresent<NonNullable<TValue>>;

type FilledPresent<TValue> = TValue extends string | number | boolean | bigint
  ? TValue
  : TValue extends readonly (infer TElement)[]
    ? FilledList<Filled<TElement>>
    : { [TKey in keyof TValue]-?: Filled<TValue[TKey]> } & ([
        OpenKeys<TValue>,
      ] extends [never]
        ? unknown
        : FilledRecord);

type FilledList<TElement> = readonly [TElement, ...TElement[]];

type NoKeys = Record<never, never>;

/** The keys a type leaves open: an object without them still fits it. */
type OpenKeys<TValue> = keyof {
  [
    TKey in keyof TValue as NoKeys extends Record<TKey, true> ? TKey : never
  ]: true;
};

const FILLED_RECORD = Symbol("filled record");

type FilledRecord = { readonly [FILLED_RECORD]: true };

/**
 * A record with one entry per value, each under a key `text` writes: an open
 * key is a text of the author like any value.
 */
export const filledRecord = <TValue>(
  text: () => string,
  ...values: FilledList<TValue>
): Record<string, TValue> & FilledRecord => ({
  ...Object.fromEntries(values.map((value) => [text(), value])),
  [FILLED_RECORD]: true,
});

true satisfies readonly [] extends Filled<string[]> ? never : true;
true satisfies NoKeys extends Filled<Record<string, string>> ? never : true;
true satisfies { name: string } extends Filled<Record<string, string>>
  ? never
  : true;
