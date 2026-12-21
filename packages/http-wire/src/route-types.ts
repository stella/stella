/**
 * The browser's view of the routes, computed from their definitions: what a
 * client sends to each path and method, and what it gets back by status. The
 * API printer uses the mounted table. The client can project a feature
 * independently from a contract with no server imports.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";

import type { WireValueMetadata } from "./index";
import type { HttpMethod } from "./routes";
import type { HttpStatusResponse } from "./status";

/** Stands in for a route the compiler cannot type; the printer refuses it. */
type RouteTypeError<TReason extends string> = {
  readonly "~routeTypeError": TReason;
};

type SchemaInput<TSchema> = TSchema extends StandardSchemaV1
  ? StandardSchemaV1.InferInput<TSchema>
  : unknown;

type SchemaOutput<TSchema> = TSchema extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<TSchema>
  : unknown;

type WireMarker = {
  readonly type: "metadata";
  readonly metadata: WireValueMetadata;
};

/**
 * A schema that reads a string standing for its output (`numberFromString`),
 * also when a further pipe wraps it (`v.pipe(numberFromString(…), v.description(…))`):
 * a pipe's first item is the schema it refines.
 */
type IsWireSchema<TSchema> = TSchema extends {
  readonly pipe: readonly [infer TRoot, ...(infer TItems)[]];
}
  ? [Extract<TItems, WireMarker>] extends [never]
    ? IsWireSchema<TRoot>
    : true
  : false;

/**
 * What a client holds for one field: the value a wire field stands for, the
 * schema's input for any other. An optional or nullable wrapper keeps its own
 * `undefined` or `null`.
 */
type FieldValue<TSchema> =
  IsWireSchema<TSchema> extends true
    ? SchemaOutput<TSchema>
    : TSchema extends { readonly wrapped: infer TWrapped }
      ? IsWireSchema<TWrapped> extends true
        ? | Exclude<SchemaInput<TSchema>, string | readonly string[]>
          | SchemaOutput<TWrapped>
        : SchemaInput<TSchema>
      : SchemaInput<TSchema>;

type ObjectValue<TEntries, TInput> = {
  [TKey in keyof TInput]: TKey extends keyof TEntries
    ? FieldValue<TEntries[TKey]>
    : TInput[TKey];
};

/**
 * What a client sends for a request slot. Path, query and form values travel
 * as strings, so the client holds the values those strings stand for and the
 * transport writes them the way `toWireInput` does.
 */
type ClientInput<TSchema> = TSchema extends {
  readonly entries: infer TEntries;
}
  ? ObjectValue<TEntries, SchemaInput<TSchema>>
  : SchemaInput<TSchema>;

type ConfigOf<TDefinition> = TDefinition extends {
  readonly config: infer TConfig;
}
  ? TConfig
  : never;

/** A declared slot's client input; `unknown` when the route declares none. */
type Slot<
  TConfig,
  TName extends "body" | "params" | "query" | "headers",
> = TName extends keyof TConfig
  ? undefined extends TConfig[TName]
    ? unknown
    : ClientInput<TConfig[TName]>
  : unknown;

/**
 * Everything a route can answer. A safe handler's own `handler` is typed by
 * its factory; an endpoint's `run` carries its handler's answer.
 */
type AnswerOf<TDefinition> = TDefinition extends {
  readonly handler: (context: never) => Promise<infer TAnswer>;
}
  ? TAnswer
  : TDefinition extends {
        readonly run: (request: never) => Promise<infer TAnswer>;
      }
    ? TAnswer
    : unknown;

/** A status a type names; one only known as `number` cannot key a response. */
type LiteralCode<TCode> = number extends TCode ? never : TCode;

type AnswerCodes<TAnswer> =
  TAnswer extends HttpStatusResponse<infer TCode> ? LiteralCode<TCode> : 200;

type AnswerAt<TAnswer, TCode> =
  TAnswer extends HttpStatusResponse<infer TAnswerCode, infer TBody>
    ? TAnswerCode extends TCode
      ? TBody
      : never
    : TCode extends 200
      ? TAnswer
      : never;

type DeclaredResponses<TConfig> = TConfig extends {
  readonly response: infer TResponses;
}
  ? TResponses
  : Record<never, never>;

/**
 * A route's answers by status. A declared response schema decides its status
 * (its output is what is sent); the handler's own answers fill the rest.
 */
type RouteResponses<TDeclared, TAnswer> = {
  [
    TCode in keyof TDeclared | AnswerCodes<TAnswer>
  ]: TCode extends keyof TDeclared
    ? SchemaOutput<TDeclared[TCode]>
    : AnswerAt<TAnswer, TCode>;
};

type ReplayHeaders<TConfig> = TConfig extends {
  readonly idempotency: { readonly type: "replay" };
}
  ? { readonly "Idempotency-Key"?: string }
  : { readonly "Idempotency-Key"?: never };

// Only raw bodies bypass response schemas. Preserve the handler type for
// OperationMismatches, and project the decoded value at the browser boundary.
type ResponseMedia<T> = T extends { responseMediaType: infer M }
  ? M
  : T extends { transport: { response: { mediaTypes: readonly (infer M)[] } } }
    ? M
    : string;

type DecodedMedia<T, M> = string extends M
  ? unknown
  : M extends `${infer Mime};${string}`
    ? DecodedMedia<T, Mime>
    : M extends "text/event-stream"
      ? ReadableStream<Uint8Array>
      : M extends `text/${string}` | ""
        ? string
        : M extends "application/octet-stream"
          ? ArrayBuffer
          : M extends "application/json" | `${string}+json`
            ? T extends { encodeJsonFile: (payload: infer P) => string }
              ? P
              : unknown
            : Blob;

type DecodedBody<T, A> = A extends Response & { readonly ok: false }
  ? never
  : A extends Response
    ? DecodedMedia<T, ResponseMedia<T>>
    : A extends Uint8Array | ArrayBuffer
      ? T extends { responseMediaType: infer M }
        ? DecodedMedia<T, M>
        : ArrayBuffer
      : A extends number | boolean
        ? string
        : A;

type ClientResponses<T, R> = {
  [K in keyof R]: DecodedBody<T, R[K]>;
};

type Answers<T> = RouteResponses<DeclaredResponses<ConfigOf<T>>, AnswerOf<T>>;

/** What one route takes and answers, as the browser client is typed from it. */
type RouteIO<TDefinition, TResponses = Answers<TDefinition>> = {
  body: Slot<ConfigOf<TDefinition>, "body">;
  params: Slot<ConfigOf<TDefinition>, "params">;
  query: Slot<ConfigOf<TDefinition>, "query">;
  headers: Slot<ConfigOf<TDefinition>, "headers"> &
    ReplayHeaders<ConfigOf<TDefinition>>;
  response: TResponses;
};

/** Check the implementation before a declared schema can mask a changed answer. */
type InferredRouteIO<TDefinition> = RouteIO<
  TDefinition,
  RouteResponses<Record<never, never>, AnswerOf<TDefinition>>
>;

type RelativePath<TPath extends string> = TPath extends `/${infer TRest}`
  ? TRest
  : TPath;

type Relative<TRoutes> = {
  [TPath in keyof TRoutes & string as RelativePath<TPath>]: TRoutes[TPath];
};

type Head<TPath extends string> = TPath extends `${infer THead}/${string}`
  ? THead
  : TPath;

// Group sibling paths once so each branch only remaps its own paths.
type PathsByHead<TRoutes> = {
  [TPath in keyof TRoutes & string as Head<TPath>]: TPath;
};

type Children<TRoutes> = Exclude<keyof PathsByHead<TRoutes> & string, "">;

type Below<TRoutes, TSegment extends string> = {
  [
    TPath in PathsByHead<TRoutes>[TSegment & keyof PathsByHead<TRoutes>] &
      keyof TRoutes &
      string as TPath extends `${TSegment}/${infer TRest}`
      ? TRest
      : TPath extends TSegment
        ? ""
        : never
  ]: TRoutes[TPath];
};

type Here<TRoutes> = TRoutes extends { readonly "": infer TMethods }
  ? TMethods
  : Record<never, never>;

type MethodName<TMethods> = Lowercase<keyof TMethods & HttpMethod>;

type MethodRoute<TMethods, TName extends string> = {
  [TMethod in keyof TMethods & HttpMethod]: Lowercase<TMethod> extends TName
    ? TMethods[TMethod]
    : never;
}[keyof TMethods & HttpMethod];

type ClientRoute<T> = RouteIO<T, ClientResponses<ConfigOf<T>, Answers<T>>>;

type RequestSlot = "params" | "query" | "headers" | "body";
type RequestSchemas<C> = {
  [K in keyof C & RequestSlot]: undefined extends C[K] ? never : C[K];
}[keyof C & RequestSlot];

// A contract supplies the factory defaults. Mounted handlers already have
// their own inferred answers, which the operation proof checks separately.
type FactoryAnswers<T, Defaults> = [Defaults] extends [never]
  ? ClientRoute<T>["response"]
  : WithRefusals<ClientRoute<T>["response"], Defaults>;

// Schema errors are produced by the HTTP pipeline before a safe handler runs.
type HttpRoute<T, InvalidInput, Defaults> = [InvalidInput, Defaults] extends [
  never,
  never,
]
  ? ClientRoute<T>
  : T extends { handler: unknown }
    ? RouteIO<
        T,
        [InvalidInput] extends [never]
          ? FactoryAnswers<T, Defaults>
          : [RequestSchemas<ConfigOf<T>>] extends [never]
            ? FactoryAnswers<T, Defaults>
            : WithInvalidInput<FactoryAnswers<T, Defaults>, InvalidInput>
      >
    : ClientRoute<T>;

type WithInvalidInput<R, InvalidInput> = {
  [Code in keyof R | 422]:
    | (Code extends keyof R ? R[Code] : never)
    | (Code extends 422 ? InvalidInput : never);
};

/**
 * One path segment's routes: its methods by lower-cased name, and the
 * segments below it, a path parameter keeping its `:name`.
 */
type RouteNode<TRoutes, InvalidInput, Defaults> = {
  [
    TKey in Children<TRoutes> | MethodName<Here<TRoutes>>
  ]: TKey extends MethodName<Here<TRoutes>>
    ? TKey extends Children<TRoutes>
      ? RouteTypeError<"a path segment has the name of a method on the same path">
      : HttpRoute<MethodRoute<Here<TRoutes>, TKey>, InvalidInput, Defaults>
    : RouteNode<Below<TRoutes, TKey>, InvalidInput, Defaults>;
};

/**
 * Full-path method routes (`RoutesOf` a group) as the segment tree a client
 * walks: `RouteTree<…>["v1"]["files"][":fileId"]["get"]`.
 */
export type RouteTree<
  TRoutes,
  InvalidInput = never,
  Defaults = never,
> = RouteNode<Relative<TRoutes>, InvalidInput, Defaults>;

type Identical<A, B> =
  (<T>(value: T) => T extends A ? 1 : 2) extends <T>(
    value: T,
  ) => T extends B ? 1 : 2
    ? true
    : false;

/** An operation may define a business error at a shared status. Its schema
 * then owns the complete answer at that status. All other refusals must
 * match the factory, even before the response schema runs. */
type WithRefusals<Declared, Refusals> = {
  [Code in keyof Declared | keyof Refusals]: Code extends keyof Declared
    ? Declared[Code]
    : Refusals[Code & keyof Refusals];
};

type WithHandlerAnswers<IO, Refusals> = {
  [K in keyof IO]: K extends "response" ? WithRefusals<IO[K], Refusals> : IO[K];
};

type Concrete<T> = [T] extends [never]
  ? false
  : unknown extends T
    ? false
    : true;

// Inspect the schema before replay headers can turn unknown into an object.
type ConcreteInputs<C> = {
  [K in keyof C & RequestSlot]: Identical<C[K], undefined> extends true
    ? true
    : Concrete<Slot<C, K>>;
}[keyof C & RequestSlot];

type ConcreteAnswers<T> = [keyof T] extends [never]
  ? false
  : number extends keyof T
    ? false
    : string extends keyof T
      ? false
      : { [K in keyof T]: Concrete<T[K]> }[keyof T];

// LiteralCode ignores dynamic status codes when building the client tree.
// An operation proof cannot ignore such a branch of the handler's union.
type KnownStatus<T> =
  T extends HttpStatusResponse<infer Code>
    ? number extends Code
      ? false
      : true
    : true;

type MatchesOperation<Expected, Actual, Refusals> = [ConfigOf<Actual>] extends [
  Omit<ConfigOf<Expected>, "path" | "method">,
]
  ? [
      Concrete<Expected>,
      Concrete<Actual>,
      Concrete<ConfigOf<Expected>>,
      Concrete<ConfigOf<Actual>>,
      ConcreteInputs<ConfigOf<Expected>>,
      ConcreteInputs<ConfigOf<Actual>>,
      // Schema-only declarations use never. Implementations need a real answer.
      unknown extends AnswerOf<Expected> ? false : true,
      Concrete<AnswerOf<Actual>>,
      KnownStatus<AnswerOf<Actual>>,
      ConcreteAnswers<ClientRoute<Expected>["response"]>,
      ConcreteAnswers<
        WithRefusals<ClientRoute<Expected>["response"], Refusals>
      >,
      Identical<
        WithHandlerAnswers<RouteIO<Expected>, Refusals>,
        InferredRouteIO<Actual>
      >,
      Identical<
        WithHandlerAnswers<RouteIO<Expected>, Refusals>,
        RouteIO<Actual>
      >,
      Identical<
        WithHandlerAnswers<ClientRoute<Expected>, Refusals>,
        ClientRoute<Actual>
      >,
    ][number] extends true
    ? true
    : false
  : false;

type LiteralKeys<T> = string extends keyof T ? never : keyof T;

type MethodMismatches<Path, Contracts, Served, Refusals> = [
  LiteralKeys<Contracts>,
] extends [never]
  ? [Path, "invalid methods"]
  : {
      [M in keyof Contracts]: M extends LiteralKeys<Served>
        ? MatchesOperation<Contracts[M], Served[M], Refusals> extends true
          ? never
          : [Path, M, "incompatible"]
        : [Path, M, "missing method"];
    }[keyof Contracts];

/** Index by the mounted path and method, so deleting or remounting an operation
 * fails the same proof as changing a handler's input or output. */
export type OperationMismatches<
  TContracts,
  TServed,
  TRefusals extends Record<number, unknown>,
> = [LiteralKeys<TContracts>] extends [never]
  ? ["invalid contracts"]
  : {
      [P in keyof TContracts]: P extends LiteralKeys<TServed>
        ? MethodMismatches<P, TContracts[P], TServed[P], TRefusals>
        : [P, "missing path"];
    }[keyof TContracts];
