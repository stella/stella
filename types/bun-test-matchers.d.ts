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

type Primitive = string | number | bigint | boolean | symbol | null | undefined;

type Ignored =
  | Date
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | RegExp
  | ArrayBuffer
  | SharedArrayBuffer
  | DataView
  | Headers
  | URLSearchParams
  | FormData
  | Request
  | Response
  | Blob
  | Promise<unknown>;

type Compared = URL | ArrayBufferView | ((...args: never[]) => unknown);

// The first parts of an expected value that are not compared. Primitives leave
// first: most fields are one, and every step here runs for each field of every
// `toMatchObject` in the tests.
// Six levels: further down, the types of a library's own objects (a schema)
// hold maps that no expected value names.
type IgnoredWithin<T, Depth extends 0[] = []> =
  IsAny<T> extends true
    ? never
    : T extends Primitive
      ? never
      : Depth["length"] extends 6
        ? never
        : T extends Ignored
          ? T
          : T extends Error
            ? // A plain object with a name and a message is compared.
              "stack" extends keyof T
              ? T
              : IgnoredInFields<T, Depth>
            : T extends Compared
              ? never
              : T extends readonly (infer Item)[]
                ? IgnoredWithin<Item, [...Depth, 0]>
                : IgnoredInFields<T, Depth>;

// Field by field: in a union of all fields, one `any` would hide the others.
type IgnoredInFields<T, Depth extends 0[]> = {
  [Key in keyof T]-?: IgnoredWithin<T[Key], [...Depth, 0]>;
}[keyof T];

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
