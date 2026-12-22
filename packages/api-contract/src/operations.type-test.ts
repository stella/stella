import { expectTypeOf } from "bun:test";

import type { JsonValue } from "./json-value";
import type { WireAnswer } from "./operations";

type Id = string & { readonly brand: unique symbol };

type Payload = {
  readonly audience: Id | undefined | null;
  extra: { only: undefined; when?: Date };
  list: (Date | undefined)[];
  tuple: readonly [undefined, Id, number?];
  metadata: JsonValue;
  untyped: unknown;
};

expectTypeOf<WireAnswer<{ 200: Payload; 204: undefined }>>().toEqualTypeOf<{
  200: {
    readonly audience?: Id | null;
    extra: { only?: never; when?: string };
    list: (string | null)[];
    tuple: readonly [null, Id, number?];
    metadata: JsonValue;
    untyped: unknown;
  };
  204: undefined;
}>();

expectTypeOf<
  WireAnswer<{ 200: { nested: { value?: string | undefined } } }>
>().toEqualTypeOf<{ 200: { nested: { value?: string } } }>();
