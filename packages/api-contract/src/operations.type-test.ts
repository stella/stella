import { expectTypeOf } from "bun:test";
import type * as v from "valibot";

import type { contactDetailsWireSchema } from "./contact-details";
import type { ApiValidationIssue } from "./error";
import type {
  HandlerErrorStatusCode,
  InvalidRequestBody,
} from "./handler-refusal";
import type { JsonValue } from "./json-value";
import type {
  bindBrowserOperations,
  BrowserOperations,
  WireAnswer,
} from "./operations";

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

// Include the framework's validation and refusal answers in the same check
// as feature successes. A status exposed only on one side would be undecodable.
type Bound = ReturnType<typeof bindBrowserOperations>[number];
type AtPath<Tree, Path extends string> = Path extends `/${infer Rest}`
  ? AtPath<Tree, Rest>
  : Path extends `${infer Key}/${infer Rest}`
    ? Key extends keyof Tree
      ? AtPath<Tree[Key], Rest>
      : never
    : Path extends keyof Tree
      ? Tree[Path]
      : never;
type PublishedStatus<Op extends Bound> = keyof AtPath<
  BrowserOperations<{ probe: true }>,
  `${Op["path"]}/${Lowercase<Op["method"]>}/response`
>;
type RuntimeStatus<Op extends Bound> =
  HandlerErrorStatusCode | keyof Op["wire"];
type StatusDrift<Op extends Bound> = Op extends Bound
  ? | Exclude<PublishedStatus<Op>, RuntimeStatus<Op>>
    | Exclude<RuntimeStatus<Op>, PublishedStatus<Op>>
  : never;
expectTypeOf<StatusDrift<Bound>>().toEqualTypeOf<never>();
