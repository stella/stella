import type { RegisteredRouter } from "@tanstack/react-router";
import { expectTypeOf } from "bun:test";

import type { PermissionInput } from "@stll/permissions";

import type { api } from "@/lib/api";
import type {
  BillingReadGrant,
  InvoicePrefillGrant,
  PermissionGrant,
  RateCardReadGrant,
} from "@/lib/organization/permissions/permission-grant";
import type { ResolvedRateOptions } from "@/lib/workspaces/queries/rates";

// A lookup without the proof is rejected.
expectTypeOf<
  Omit<ResolvedRateOptions, "grant">
>().not.toExtend<ResolvedRateOptions>();

// Neither a permission check's answer nor a look-alike is the proof.
expectTypeOf<boolean>().not.toExtend<BillingReadGrant>();
expectTypeOf<Record<string, () => void>>().not.toExtend<BillingReadGrant>();

// A grant serves a read that needs fewer rights, never one that needs others.
expectTypeOf<RateCardReadGrant>().toExtend<BillingReadGrant>();
expectTypeOf<InvoicePrefillGrant>().toExtend<BillingReadGrant>();
expectTypeOf<BillingReadGrant>().not.toExtend<RateCardReadGrant>();
expectTypeOf<BillingReadGrant>().not.toExtend<InvoicePrefillGrant>();
expectTypeOf<InvoicePrefillGrant>().not.toExtend<RateCardReadGrant>();

// A check whose type does not say which rights it asked for proves none.
expectTypeOf<
  PermissionGrant<PermissionInput>
>().not.toExtend<BillingReadGrant>();
expectTypeOf<PermissionGrant<{ rate: ("read" | "create")[] }>>().not.toExtend<
  PermissionGrant<{ rate: ["read"] }>
>();

// The client asks for the grant wherever the API would refuse a plain member.
type RateCardsRead = Parameters<(typeof api)["rate-cards"]["get"]>[0];
expectTypeOf<RateCardsRead["grant"]>().toEqualTypeOf<
  PermissionGrant<{
    billing: ["read"];
    rate: ["read"];
    workspace: ["read"];
  }>
>();
expectTypeOf<RateCardReadGrant>().toExtend<RateCardsRead["grant"]>();
expectTypeOf<BillingReadGrant>().not.toExtend<RateCardsRead["grant"]>();

// A route context is as old as the navigation, so none may carry a grant: a
// page takes it live from `PermissionGate`, a loader from
// `ensurePermissionGrant`.
type RoutesById = RegisteredRouter["routesById"];
type IsGrant<T> = [T] extends [never]
  ? false
  : T extends PermissionGrant<Record<never, never>>
    ? true
    : false;
type GrantHeldBy<TContext> = {
  [TKey in keyof TContext]-?: true extends IsGrant<NonNullable<TContext[TKey]>>
    ? TKey
    : never;
}[keyof TContext];
expectTypeOf<
  GrantHeldBy<{ grant: BillingReadGrant | null }>
>().toEqualTypeOf<"grant">();
expectTypeOf<
  {
    [TId in keyof RoutesById]: GrantHeldBy<
      RoutesById[TId]["types"]["allContext"]
    >;
  }[keyof RoutesById]
>().toBeNever();
