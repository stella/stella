import type { StandardSchemaV1 } from "@standard-schema/spec";
import { expectTypeOf } from "bun:test";

import type { OperationMismatches } from "./route-types";
import type { HttpStatusResponse } from "./status";

type Detail = { readonly id: string; settings: { name?: string } };
type Config = { response: { 200: StandardSchemaV1<Detail> } };
type Methods<T> = { "/detail": { GET: T } };
type Route<T, C = Config> = Methods<{ config: C; handler: () => Promise<T> }>;
type Contract = Route<never>;
type Refusals = { 404: { message: string } };
type Served<T, C = Config> = Route<
  T | HttpStatusResponse<404, Refusals[404]>,
  C
>;
type Drift<T> = OperationMismatches<Contract, T, Refusals>;
type Incompatible = ["/detail", "GET", "incompatible"];

expectTypeOf<Drift<Served<Detail>>>().toEqualTypeOf<never>();
expectTypeOf<
  Drift<Served<Detail & { hidden: string }>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Served<Omit<Detail, "id">>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<{ id: string; settings: { name?: string } }>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<{ readonly id: string; settings: { name: string } }>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<Detail | HttpStatusResponse<201, Detail>>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<Detail, Record<never, never>>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Record<never, never>>>().toEqualTypeOf<
  ["/detail", "missing path"]
>();
expectTypeOf<
  Drift<{ "/detail": { POST: Served<Detail>["/detail"]["GET"] } }>
>().toEqualTypeOf<["/detail", "GET", "missing method"]>();

// The contract's schema can supply its answer. The implementation must still return it.
type Untyped = ReturnType<typeof JSON.parse>;
expectTypeOf<
  OperationMismatches<Route<unknown>, Served<Detail>, Refusals>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Route<never>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Route<unknown>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Route<Untyped>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Methods<never>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Methods<unknown>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Methods<Untyped>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Served<Detail, Untyped>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<OperationMismatches<never, never, Refusals>>().toEqualTypeOf<
  ["invalid contracts"]
>();
expectTypeOf<
  OperationMismatches<{ "/detail": never }, Served<Detail>, Refusals>
>().toEqualTypeOf<["/detail", "invalid methods"]>();
expectTypeOf<
  OperationMismatches<Methods<never>, Methods<never>, Refusals>
>().toEqualTypeOf<Incompatible>();

type BusinessError = { reason: string };
type BusinessConfig = {
  response: {
    200: StandardSchemaV1<Detail>;
    404: StandardSchemaV1<BusinessError>;
  };
};
type BusinessDrift<T> = OperationMismatches<
  Route<never, BusinessConfig>,
  T,
  Refusals
>;
type BusinessRoute = Route<
  Detail | HttpStatusResponse<404, BusinessError>,
  BusinessConfig
>;
expectTypeOf<BusinessDrift<BusinessRoute>>().toEqualTypeOf<never>();
expectTypeOf<
  BusinessDrift<Served<Detail, BusinessConfig>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Route<Detail>>>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Route<Detail | HttpStatusResponse<404, BusinessError>>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<BusinessRoute>>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<Detail, BusinessConfig>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<Detail | HttpStatusResponse<number, Detail>>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<Drift<Record<string, Served<Detail>["/detail"]>>>().toEqualTypeOf<
  ["/detail", "missing path"]
>();
type OpaqueSchema = { response: { 200: StandardSchemaV1<unknown> } };
expectTypeOf<
  OperationMismatches<
    Route<never, OpaqueSchema>,
    Served<unknown, OpaqueSchema>,
    Refusals
  >
>().toEqualTypeOf<Incompatible>();
type EmptyBody = HttpStatusResponse<204, undefined>;
type NoContent = Record<never, never>;
expectTypeOf<
  OperationMismatches<
    Route<EmptyBody, NoContent>,
    Served<EmptyBody, NoContent>,
    Refusals
  >
>().toEqualTypeOf<never>();

type RefusalDrift<T> = OperationMismatches<
  Contract,
  Route<Detail | HttpStatusResponse<404, T>>,
  { 404: T }
>;
expectTypeOf<RefusalDrift<unknown>>().toEqualTypeOf<Incompatible>();
expectTypeOf<RefusalDrift<Untyped>>().toEqualTypeOf<Incompatible>();
expectTypeOf<RefusalDrift<never>>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  OperationMismatches<Contract, Served<Detail>, Record<string, Detail>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  OperationMismatches<Contract, Served<Detail>, Record<number, unknown>>
>().toEqualTypeOf<Incompatible>();

type InputDrift<Input> = OperationMismatches<
  Route<never, Config & Input>,
  Served<Detail, Config & Input>,
  Refusals
>;
expectTypeOf<
  InputDrift<{ query: StandardSchemaV1<unknown> }>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  InputDrift<{ params: StandardSchemaV1<Untyped> }>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  InputDrift<{ headers: StandardSchemaV1<unknown> }>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<InputDrift<{ body: Untyped }>>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  Drift<Served<Detail, Config & { query: StandardSchemaV1<unknown> }>>
>().toEqualTypeOf<Incompatible>();
expectTypeOf<
  InputDrift<{ query: StandardSchemaV1<Detail> }>
>().toEqualTypeOf<never>();
expectTypeOf<InputDrift<{ query: undefined }>>().toEqualTypeOf<never>();
