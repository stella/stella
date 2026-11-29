import { panic } from "better-result";
import { and, eq, isNull, or } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import type { RateTableScope } from "@stll/api-contract/billing";
import type { PermissionInput } from "@stll/permissions";

import { billingCodes, rateTables } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockRateCardOrganization,
  lockRateTableWorkspace,
} from "@/api/lib/db/aggregate-lock";

/** Reading a rate card shows money, like reading a matter's rates. */
export const RATE_CARD_READ_PERMISSION = {
  billing: ["read"],
  rate: ["read"],
} as const satisfies PermissionInput;

/** Who owns a rate table. Mirrors `rate_tables_scope_owner_check`. */
export type RateTableOwner =
  | { scope: "organization" }
  | { scope: "client"; clientId: SafeId<"contact"> }
  | { scope: "matter"; workspaceId: SafeId<"workspace"> };

/** Who owns a billing code. Mirrors `billing_codes_scope_owner_check`. */
export type BillingCodeOwner =
  | { scope: "organization" }
  | { scope: "matter"; workspaceId: SafeId<"workspace"> };

type RateTableOwnerRow = {
  scope: RateTableScope;
  workspaceId: SafeId<"workspace"> | null;
  clientId: SafeId<"contact"> | null;
};

/** Read a stored row's owner; the owner check makes any other shape impossible. */
export const rateTableOwnerOf = ({
  scope,
  workspaceId,
  clientId,
}: RateTableOwnerRow): RateTableOwner => {
  switch (scope) {
    case "organization":
      return workspaceId === null && clientId === null
        ? { scope }
        : panic("Firm rate table carries a matter or client");
    case "client":
      return workspaceId === null && clientId !== null
        ? { scope, clientId }
        : panic("Client rate table must name only its client");
    case "matter":
      return workspaceId !== null && clientId === null
        ? { scope, workspaceId }
        : panic("Matter rate table must name only its matter");
    default:
      scope satisfies never;
      return panic("Unknown rate table scope");
  }
};

/** The owner columns a new table row is written with. */
export const rateTableOwnerColumns = (owner: RateTableOwner) => {
  switch (owner.scope) {
    case "organization":
      return { scope: owner.scope, workspaceId: null, clientId: null };
    case "client":
      return {
        scope: owner.scope,
        workspaceId: null,
        clientId: owner.clientId,
      };
    case "matter":
      return {
        scope: owner.scope,
        workspaceId: owner.workspaceId,
        clientId: null,
      };
    default:
      owner satisfies never;
      return panic("Unknown rate table scope");
  }
};

/** A line's matter column: its table's matter, none on firm and client tables. */
export const rateEntryWorkspaceId = (owner: RateTableOwner) =>
  owner.scope === "matter" ? owner.workspaceId : null;

/** Selects exactly the owner's tables in the organization. */
export const rateTableOwnerCondition = (
  organizationId: SafeId<"organization">,
  owner: RateTableOwner,
): SQL => {
  const organization = eq(rateTables.organizationId, organizationId);
  switch (owner.scope) {
    case "organization":
      return (
        and(
          organization,
          eq(rateTables.scope, owner.scope),
          isNull(rateTables.workspaceId),
          isNull(rateTables.clientId),
        ) ?? panic("Missing firm rate table condition")
      );
    case "client":
      return (
        and(
          organization,
          eq(rateTables.scope, owner.scope),
          isNull(rateTables.workspaceId),
          eq(rateTables.clientId, owner.clientId),
        ) ?? panic("Missing client rate table condition")
      );
    case "matter":
      return (
        and(
          organization,
          eq(rateTables.scope, owner.scope),
          eq(rateTables.workspaceId, owner.workspaceId),
        ) ?? panic("Missing matter rate table condition")
      );
    default:
      owner satisfies never;
      return panic("Unknown rate table scope");
  }
};

/**
 * Serializes every table write of one owner. Matter tables keep the matter
 * lock older builds take; firm and client tables share the organization's
 * rate-card lock.
 */
export const lockRateTableOwner = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
  owner: RateTableOwner,
) => {
  switch (owner.scope) {
    case "organization":
    case "client":
      await lockRateCardOrganization(tx, organizationId);
      return;
    case "matter":
      await lockRateTableWorkspace(tx, owner.workspaceId);
      return;
    default:
      owner satisfies never;
      panic("Unknown rate table scope");
  }
};

/**
 * The activity codes a table's lines may name: a matter table uses the
 * firm's codes and its own matter's; firm and client tables only the firm's.
 */
export const usableActivityCodeCondition = (
  organizationId: SafeId<"organization">,
  owner: RateTableOwner,
): SQL => {
  const firmCode = and(
    eq(billingCodes.organizationId, organizationId),
    eq(billingCodes.scope, "organization"),
    isNull(billingCodes.workspaceId),
  );
  const activity = eq(billingCodes.type, "activity");
  switch (owner.scope) {
    case "organization":
    case "client":
      return and(activity, firmCode) ?? panic("Missing firm code condition");
    case "matter":
      return (
        and(
          activity,
          or(
            firmCode,
            and(
              eq(billingCodes.scope, "matter"),
              eq(billingCodes.workspaceId, owner.workspaceId),
            ),
          ),
        ) ?? panic("Missing matter code condition")
      );
    default:
      owner satisfies never;
      return panic("Unknown rate table scope");
  }
};

/** Selects exactly the owner's billing codes in the organization. */
export const billingCodeOwnerCondition = (
  organizationId: SafeId<"organization">,
  owner: BillingCodeOwner,
): SQL => {
  switch (owner.scope) {
    case "organization":
      return (
        and(
          eq(billingCodes.organizationId, organizationId),
          eq(billingCodes.scope, owner.scope),
          isNull(billingCodes.workspaceId),
        ) ?? panic("Missing firm code condition")
      );
    case "matter":
      return (
        and(
          eq(billingCodes.organizationId, organizationId),
          eq(billingCodes.scope, owner.scope),
          eq(billingCodes.workspaceId, owner.workspaceId),
        ) ?? panic("Missing matter code condition")
      );
    default:
      owner satisfies never;
      return panic("Unknown billing code scope");
  }
};
