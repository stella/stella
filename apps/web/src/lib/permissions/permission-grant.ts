import type { OrganizationRoleName } from "@stll/auth-model";
import {
  BILLING_MATTER_READ_PERMISSION,
  memberHasPermissions,
} from "@stll/permissions";
import type { PermissionInput } from "@stll/permissions";

const PERMISSION_GRANT: unique symbol = Symbol("permission-grant");

type IsUnion<T, TWhole = T> = T extends unknown
  ? [TWhole] extends [T]
    ? false
    : true
  : never;

/**
 * A list typed as "read or create" may hold only one of them, so an element
 * that is not one exact action proves nothing.
 */
type ExactActions<TActions> = {
  [TIndex in keyof TActions]: true extends IsUnion<TActions[TIndex]>
    ? never
    : TActions[TIndex];
};

/** `{ billing: ["read"] }` as `"billing:read"`. */
type RightsOf<P> = {
  [TResource in keyof P & string]: ExactActions<
    P[TResource]
  > extends readonly (infer TAction extends string)[]
    ? `${TResource}:${TAction}`
    : never;
}[keyof P & string];

/**
 * Proof that the signed-in member holds the permissions `P`. The symbol stays
 * in this module, so only `permissionGrantFor` can make one, and a read that
 * asks for a grant cannot be built without checking. A grant also serves a
 * read that needs fewer permissions, never one that needs others.
 */
export type PermissionGrant<P> = {
  readonly [PERMISSION_GRANT]: (right: RightsOf<P>) => void;
};

const provesRights = () => undefined;

type PermissionGrantOptions<P extends PermissionInput> = {
  role: OrganizationRoleName;
  billingAccess: boolean;
  permissions: P;
};

export const permissionGrantFor = <const P extends PermissionInput>({
  role,
  billingAccess,
  permissions,
}: PermissionGrantOptions<P>): PermissionGrant<P> | null =>
  memberHasPermissions({ role, billingAccess, permissions })
    ? { [PERMISSION_GRANT]: provesRights }
    : null;

/** Reading a matter's money: rates, expenses and invoices. */
export type BillingReadGrant = PermissionGrant<
  typeof BILLING_MATTER_READ_PERMISSION
>;

/** Reading the organization's and clients' rate cards and the team's codes. */
export const RATE_CARD_READ_PERMISSION = {
  ...BILLING_MATTER_READ_PERMISSION,
  rate: ["read"],
} satisfies PermissionInput;
export type RateCardReadGrant = PermissionGrant<
  typeof RATE_CARD_READ_PERMISSION
>;

/** Reading what a new invoice starts from. */
export const INVOICE_PREFILL_PERMISSION = {
  ...BILLING_MATTER_READ_PERMISSION,
  invoice: ["create"],
} satisfies PermissionInput;
export type InvoicePrefillGrant = PermissionGrant<
  typeof INVOICE_PREFILL_PERMISSION
>;
