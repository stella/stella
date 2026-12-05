/** The members of the union `TShape` that `TArgs` is assignable to. */
type MatchingShape<TArgs, TShape> = TShape extends unknown
  ? TArgs extends TShape
    ? TShape
    : never
  : never;

/** Every key any member of the union `TShape` declares. */
type ShapeKey<TShape> = TShape extends unknown ? keyof TShape : never;

/** What the members of `TShape` that declare `TKey` take under it. */
type ShapeValue<TShape, TKey extends PropertyKey> = TShape extends unknown
  ? TKey extends keyof TShape
    ? TShape[TKey]
    : never
  : never;

/**
 * `TArgs` when it carries only keys `TShape` declares, at every depth; each
 * key `TShape` lacks becomes `never`, and so does an index signature where
 * `TShape` has none. A plain parameter of type `TShape` would accept a
 * `Record<string, unknown>` for a tool whose inputs are all optional, and an
 * object with extra keys when it is not a fresh literal.
 */
export type ExactMcpToolArgs<TArgs, TShape> = unknown extends TShape
  ? TArgs
  : // A branded string is an intersection with an object; it has no keys to
    // check.
    TArgs extends string | number | boolean | bigint | symbol | null | undefined
    ? TArgs
    : string extends keyof TShape
      ? TArgs
      : string extends keyof TArgs
        ? never
        : TArgs extends readonly (infer TElement)[]
          ? TShape extends readonly (infer TShapeElement)[]
            ? readonly ExactMcpToolArgs<TElement, TShapeElement>[]
            : TArgs
          : TArgs extends Date
            ? TArgs
            : TArgs extends object
              ? [MatchingShape<TArgs, TShape>] extends [never]
                ? TArgs
                : {
                    [TKey in keyof TArgs]: TKey extends ShapeKey<
                      MatchingShape<TArgs, TShape>
                    >
                      ? ExactMcpToolArgs<
                          TArgs[TKey],
                          Exclude<
                            ShapeValue<MatchingShape<TArgs, TShape>, TKey>,
                            undefined
                          >
                        >
                      : never;
                  }
              : TArgs;
