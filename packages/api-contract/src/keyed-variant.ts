import * as v from "valibot";

/**
 * The branch record a keyed variant takes: each branch stands under a
 * discriminator value it accepts. A branch under a value it does not accept
 * becomes `never`, so mis-keying fails to compile.
 */
type KeyedBranches<
  TKey extends string,
  TBranches extends Readonly<Record<string, v.VariantOptions<TKey>[number]>>,
> = {
  readonly [K in keyof TBranches]: v.InferInput<TBranches[K]> extends Readonly<
    Record<TKey, infer TValue>
  >
    ? K extends TValue
      ? TBranches[K]
      : never
    : never;
};

/**
 * A variant built from its branches keyed by every discriminator value they
 * accept (a branch with a picklist stands under each of its values).
 *
 * The compiler checks that each branch accepts the value it stands under. A
 * schema derived from another (a chat projection, a response schema) keys its
 * branches the same way and states
 * `satisfies Record<keyof typeof SOURCE_BRANCHES, unknown>`, so a value the
 * source gains and the derived schema lacks, or one it names that the source
 * does not, fails to compile too. No branch is ever taken by its position.
 */
export const keyedVariant = <
  const TKey extends string,
  const TBranches extends Readonly<
    Record<string, v.VariantOptions<TKey>[number]>
  >,
>(
  key: TKey,
  branches: TBranches & KeyedBranches<TKey, TBranches>,
) =>
  v.variant(key, [
    ...new Set<TBranches[keyof TBranches]>(Object.values(branches)),
  ]);

/**
 * A union built from its branches by name, for shapes no single literal key
 * tells apart. A schema derived from it names the same branches and states
 * `satisfies Record<keyof typeof SOURCE_BRANCHES, unknown>`, so a branch the
 * source gains and the derived schema lacks fails to compile. A derived
 * schema that leaves a source branch out says so with `null` under its name.
 */
export const keyedUnion = <
  const TBranches extends Readonly<
    Record<string, v.UnionOptions[number] | null>
  >,
>(
  branches: TBranches,
) =>
  v.union([
    ...new Set(
      Object.values(branches).filter(
        (branch): branch is Exclude<TBranches[keyof TBranches], null> =>
          branch !== null,
      ),
    ),
  ]);
