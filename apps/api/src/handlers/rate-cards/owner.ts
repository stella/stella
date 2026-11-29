import { panic, Result } from "better-result";
import { and, eq, isNull } from "drizzle-orm";
import * as v from "valibot";

import type { PermissionInput } from "@stll/permissions";

import type { SafeDb } from "@/api/db/safe-db";
import { contacts, rateTables } from "@/api/db/schema";
import { rateTableOwnerOf } from "@/api/lib/billing/rate-table-owner";
import type { RateTableOwner } from "@/api/lib/billing/rate-table-owner";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/** Reading a rate card shows money, like reading a matter's rates. */
export const RATE_CARD_READ_PERMISSION = {
  billing: ["read"],
  rate: ["read"],
} as const satisfies PermissionInput;

const clientIdSchema = resourceIdSchema("contact", {
  description: "The client contact whose rate card this is",
});

/** A rate card's owner: the firm, or one client. Matter tables live under rates.*. */
export const rateCardOwnerSchema = v.variant("scope", [
  v.object({ scope: v.literal("organization") }),
  v.object({ scope: v.literal("client"), clientId: clientIdSchema }),
]);

export const rateCardOwnerVariants = <TEntries extends v.ObjectEntries>(
  entries: TEntries,
) =>
  v.variant("scope", [
    v.object({ scope: v.literal("organization"), ...entries }),
    v.object({
      scope: v.literal("client"),
      clientId: clientIdSchema,
      ...entries,
    }),
  ]);

export type RateCardOwner = Extract<
  RateTableOwner,
  { scope: "organization" | "client" }
>;

type RateCardOwnerInput =
  { scope: "organization" } | { scope: "client"; clientId: SafeId<"contact"> };

/**
 * A requested owner, its client checked: a client card belongs to a contact
 * the caller's organization holds.
 */
export const authorizeRateCardOwner = async ({
  safeDb,
  organizationId,
  owner,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  owner: RateCardOwnerInput;
}) =>
  await Result.gen(async function* () {
    switch (owner.scope) {
      case "organization":
        return Result.ok<RateCardOwner>({ scope: owner.scope });
      case "client": {
        const clients = yield* Result.await(
          safeDb((tx) =>
            tx
              .select({ id: contacts.id })
              .from(contacts)
              .where(
                and(
                  eq(contacts.id, owner.clientId),
                  eq(contacts.organizationId, organizationId),
                ),
              )
              .limit(1),
          ),
        );
        if (clients.length === 0) {
          return Result.err(
            new HandlerError({
              status: 404,
              code: "client_not_found",
              message: "Client not found",
            }),
          );
        }
        return Result.ok<RateCardOwner>({
          scope: owner.scope,
          clientId: owner.clientId,
        });
      }
      default:
        owner satisfies never;
        return panic("Unknown rate card scope");
    }
  });

/** The owner of a firm or client table; matter tables are not rate cards. */
export const loadRateCardOwner = async ({
  safeDb,
  organizationId,
  rateTableId,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  rateTableId: SafeId<"rateTable">;
}) =>
  await Result.gen(async function* () {
    const rows = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            scope: rateTables.scope,
            workspaceId: rateTables.workspaceId,
            clientId: rateTables.clientId,
          })
          .from(rateTables)
          .where(
            and(
              eq(rateTables.id, rateTableId),
              eq(rateTables.organizationId, organizationId),
              isNull(rateTables.workspaceId),
            ),
          )
          .limit(1),
      ),
    );
    const row = rows.at(0);
    if (row === undefined) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "rate_table_not_found",
          message: "Rate table not found",
        }),
      );
    }
    const owner = rateTableOwnerOf(row);
    switch (owner.scope) {
      case "organization":
      case "client":
        return Result.ok<RateCardOwner>(owner);
      case "matter":
        return panic("A table without a matter read as a matter table");
      default:
        owner satisfies never;
        return panic("Unknown rate table scope");
    }
  });

export const rateCardEntryParamsSchema = v.object({
  rateTableId: resourceIdSchema("rateTable"),
});
