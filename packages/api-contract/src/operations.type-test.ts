import { expectTypeOf } from "bun:test";
import type * as v from "valibot";

import type { contactDetailsWireSchema } from "./contact-details";
import type { ApiValidationIssue } from "./error";
import type { InvalidRequestBody } from "./handler-refusal";
import type { JsonValue } from "./json-value";
import type { BrowserOperations, WireAnswer } from "./operations";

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

type ContactAnswer =
  BrowserOperations<never>["v1"]["contacts"][":contactId"]["get"]["response"][200];
expectTypeOf<
  v.InferOutput<typeof contactDetailsWireSchema>
>().toEqualTypeOf<ContactAnswer>();
expectTypeOf<
  InvalidRequestBody["issues"][number]
>().toEqualTypeOf<ApiValidationIssue>();
