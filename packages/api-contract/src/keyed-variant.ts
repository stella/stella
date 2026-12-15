import * as v from "valibot";

/**
 * A variant built from its branches keyed by every discriminator value they
 * accept (a branch with a picklist stands under each of its values).
 *
 * A schema derived from another (a chat projection, a response schema)
 * keys its branches the same way and states
 * `satisfies Record<keyof typeof SOURCE_BRANCHES, unknown>`, so a value the
 * source gains and the derived schema lacks, or one it names that the source
 * does not, fails to compile. No branch is ever taken by its position.
 */
export const keyedVariant = <
  const TKey extends string,
  const TBranch extends v.VariantOptions<TKey>[number],
>(
  key: TKey,
  branches: Readonly<Record<string, TBranch>>,
) => v.variant(key, [...new Set(Object.values(branches))]);

type KeyedObject<TKey extends string> = {
  readonly entries: Readonly<Record<TKey, v.GenericSchema>>;
};

/**
 * The discriminator values a keyed branch record names that its branch does
 * not accept. Empty for a sound record; each record's tests assert it.
 */
export const misKeyedBranches = <TKey extends string>(
  key: TKey,
  branches: Readonly<Record<string, KeyedObject<TKey>>>,
): string[] =>
  Object.entries(branches).flatMap(([value, { entries }]) => {
    const discriminator: v.GenericSchema = entries[key];
    return v.is(discriminator, value) ? [] : [value];
  });
