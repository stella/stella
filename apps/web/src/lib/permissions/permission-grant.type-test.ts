import { expectTypeOf } from "bun:test";

import type { PermissionInput } from "@stll/permissions";

import type { api } from "@/lib/api";
import type {
  BillingReadGrant,
  InvoicePrefillGrant,
  PermissionGrant,
  RateCardReadGrant,
} from "@/lib/permissions/permission-grant";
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
