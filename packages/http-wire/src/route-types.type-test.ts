import type { StandardSchemaV1 } from "@standard-schema/spec";
import { expectTypeOf } from "bun:test";

import type { OperationMismatches } from "./route-types";
import type { HttpStatusResponse } from "./status";

type Detail = { readonly id: string; settings: { name?: string } };
type Config = { response: { 200: StandardSchemaV1<Detail> } };
type Contract = {
  "/detail": { GET: { config: Config; handler: () => Promise<never> } };
};
type Served<T, C = Config> = {
  "/detail": {
    GET: {
      config: C;
      handler: () => Promise<T | HttpStatusResponse<404, { message: string }>>;
    };
  };
};
type Drift<T> = OperationMismatches<Contract, T, 404>;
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
  ["/detail", "GET", "missing path"]
>();
expectTypeOf<
  Drift<{ "/detail": { POST: Served<Detail>["/detail"]["GET"] } }>
>().toEqualTypeOf<["/detail", "GET", "missing method"]>();
