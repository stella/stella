type Primitive = string | number | boolean | bigint | symbol | null | undefined;

/**
 * `TShape` with every array readonly. Arguments are read as `const`, so a
 * literal list arrives as a readonly tuple, which a mutable array type of the
 * schema's input would refuse although the tool takes it.
 */
type ReadonlyArrays<TShape> = TShape extends readonly (infer TElement)[]
  ? readonly ReadonlyArrays<TElement>[]
  : TShape extends Primitive | Date
    ? TShape
    : TShape extends object
      ? { [TKey in keyof TShape]: ReadonlyArrays<TShape[TKey]> }
      : TShape;

/** The members of the union `TShape` that `TArgs` fits. */
type MatchingShape<TArgs, TShape> = TShape extends unknown
  ? TArgs extends ReadonlyArrays<TShape>
    ? TShape
    : never
  : never;

/**
 * `TArgs` when it fits `TShape` exactly, at every depth. A key `TShape` lacks
 * becomes `never`, and so does an index signature where `TShape` has none; a
 * value that does not fit, or a missing required key, gives `TShape` there,
 * so the error names what the input takes. A plain parameter of type
 * `TShape` would accept a `Record<string, unknown>` for a tool whose inputs
 * are all optional, and an object with extra keys when it is not a fresh
 * literal.
 */
export type ExactMcpToolArgs<TArgs, TShape> = unknown extends TShape
  ? TArgs
  : // A branded string is an intersection with an object; it has no keys to
    // check. A key's value was matched with its parent, where an optional key
    // may also hold `undefined`.
    TArgs extends Primitive
    ? TArgs extends TShape | undefined
      ? TArgs
      : TShape
    : string extends keyof TShape
      ? TArgs extends ReadonlyArrays<TShape>
        ? TArgs
        : TShape
      : string extends keyof TArgs
        ? never
        : TArgs extends readonly (infer TElement)[]
          ? TShape extends readonly (infer TShapeElement)[]
            ? readonly ExactMcpToolArgs<TElement, TShapeElement>[]
            : TShape
          : TArgs extends Date
            ? TArgs extends TShape | undefined
              ? TArgs
              : TShape
            : [MatchingShape<TArgs, TShape>] extends [never]
              ? TShape
              : {
                  [TKey in keyof TArgs]: TKey extends keyof MatchingShape<
                    TArgs,
                    TShape
                  >
                    ? ExactMcpToolArgs<
                        TArgs[TKey],
                        Exclude<MatchingShape<TArgs, TShape>[TKey], undefined>
                      >
                    : never;
                };
