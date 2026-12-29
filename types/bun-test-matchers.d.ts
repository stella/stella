// `toMatchObject` accepts any two dates, maps, sets, patterns, buffers, errors,
// headers, form values or promises as equal, so an expected one checks nothing.
// Of a request, a response or a blob it ignores the body and the headers.
// Here they do not compile. Two functions are equal to it too, which a type
// cannot tell from the methods of a class instance.
// Wrap the object in `expect.objectContaining`, which compares the content; for
// a request, response, blob, form, view or promise use `toBe`, or compare what
// it holds. Remove this file when Bun compares them (oven-sh/bun#44405).
import "bun:test";

type IsAny<T> = 0 extends 1 & T ? true : false;

type IgnoredKind<T> = T extends Date
  ? "Date"
  : T extends ReadonlyMap<unknown, unknown>
    ? "Map"
    : T extends ReadonlySet<unknown>
      ? "Set"
      : T extends RegExp
        ? "RegExp"
        : T extends ArrayBuffer | SharedArrayBuffer | DataView
          ? "bytes"
          : T extends Headers | URLSearchParams | FormData
            ? "Headers, URLSearchParams or FormData"
            : T extends Request | Response | Blob
              ? "the body or headers of a Request, Response or Blob"
              : T extends Promise<unknown>
                ? "Promise"
                : T extends Error
                  ? // A plain object with a name and a message is compared.
                    "stack" extends keyof T
                    ? "Error"
                    : never
                  : never;

type Leaf =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined
  | URL
  | ArrayBufferView
  | ((...args: never[]) => unknown);

// Six levels: further down, the types of a library's own objects (a schema)
// hold maps that no expected value names.
type IgnoredWithin<T, Depth extends 0[] = []> = Depth["length"] extends 6
  ? never
  : IsAny<T> extends true
    ? never
    : [IgnoredKind<T>] extends [never]
      ? T extends Leaf
        ? never
        : T extends readonly (infer Item)[]
          ? IgnoredWithin<Item, [...Depth, 0]>
          : T extends object
            ? {
                [Key in keyof T]-?: IgnoredWithin<T[Key], [...Depth, 0]>;
              }[keyof T]
            : never
      : IgnoredKind<T>;

declare module "bun:test" {
  interface Matchers<T> {
    toMatchObject<Subset extends object>(
      subset: Subset &
        ([IgnoredWithin<Subset>] extends [never]
          ? unknown
          : { NOT_COMPARED_BY_TO_MATCH_OBJECT: IgnoredWithin<Subset> }),
    ): void;
  }
}
