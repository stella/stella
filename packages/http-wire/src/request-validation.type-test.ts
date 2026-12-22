import type { StandardSchemaV1 } from "@standard-schema/spec";
import { expectTypeOf } from "bun:test";

import type { RouteTree } from "./route-types";
import type { HttpStatusResponse } from "./status";

type Validation = { issues: { field: string }[] };
type Refusal = { message: string };
type Query = { query: StandardSchemaV1<{ name: string }> };
type Detail = { id: string };
type Handler<C, Answer = Detail> = {
  config: C;
  handler: () => Promise<Answer>;
};
type Routes = {
  "/find": { GET: Handler<Query> };
  "/update": {
    POST: Handler<Query, Detail | HttpStatusResponse<422, Refusal>>;
  };
  "/list": { GET: Handler<Record<never, never>> };
  "/empty": { GET: Handler<{ query: undefined }> };
};
type Validated = RouteTree<Routes, Validation>;
expectTypeOf<Validated["find"]["get"]["response"]>().toEqualTypeOf<{
  200: Detail;
  422: Validation;
}>();
expectTypeOf<Validated["update"]["post"]["response"][422]>().toEqualTypeOf<
  Validation | Refusal
>();
expectTypeOf<Validated["list"]["get"]["response"]>().toEqualTypeOf<{
  200: Detail;
}>();
expectTypeOf<Validated["empty"]["get"]["response"]>().toEqualTypeOf<{
  200: Detail;
}>();
expectTypeOf<RouteTree<Routes>["find"]["get"]["response"]>().toEqualTypeOf<{
  200: Detail;
}>();
type Contracts = RouteTree<Routes, Validation, { 422: Refusal }>;
expectTypeOf<Contracts["find"]["get"]["response"][422]>().toEqualTypeOf<
  Validation | Refusal
>();
expectTypeOf<
  Contracts["list"]["get"]["response"][422]
>().toEqualTypeOf<Refusal>();
