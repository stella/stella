import { Result } from "better-result";
import { and, eq, isNotNull, isNull } from "drizzle-orm";

import { sellerProfiles } from "@/api/db/schema";
import { sellerProfileRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { sellerProfileParams } from "@/api/handlers/seller-profiles/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  pruneSellerLogos,
  sellerLogoKeyCutoff,
} from "@/api/lib/billing/seller-logo/storage";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

import { readSellerLogoKey } from "./current-key";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Remove an active issuer profile's logo; its documents then print the " +
    "issuer's name in its place. Removing a logo the profile does not have " +
    "succeeds without a change.",
  permissions: { organizationSettings: ["update"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  featureAccess: { featureId: "time-billing", type: "required" },
  mcp: { type: "capability", reason: "billing_admin", consumesServices: false },
  realtime: sellerProfileRealtimeUpdates,
  params: sellerProfileParams,
  aggregateMutation: {
    type: "independent",
    reason:
      "One guarded update clearing the profile's logo columns, audited in the same transaction.",
  },
} satisfies HandlerConfig;

export default createSafeRootHandler(
  config,
  async function* ({ params, safeDb, session, recordAuditEvent }) {
    const owner = {
      organizationId: session.activeOrganizationId,
      sellerProfileId: params.sellerProfileId,
    };
    // Taken before the row changes: an upload opened after this point may
    // still store its logo, and the cleanup below leaves it alone.
    const cutoff = sellerLogoKeyCutoff(owner);
    const removed = yield* Result.await(
      safeDb(async (tx) => {
        const activeProfile = and(
          eq(sellerProfiles.id, params.sellerProfileId),
          eq(sellerProfiles.organizationId, owner.organizationId),
          isNull(sellerProfiles.archivedAt),
        );
        const cleared = await tx
          .update(sellerProfiles)
          .set({ logoS3Key: null, logoFormat: null, updatedAt: new Date() })
          .where(and(activeProfile, isNotNull(sellerProfiles.logoS3Key)))
          .returning({ id: sellerProfiles.id });
        const updated = cleared.at(0);
        if (updated !== undefined) {
          await recordAuditEvent(tx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.SELLER_PROFILE,
            resourceId: updated.id,
            workspaceId: null,
            metadata: { changedFields: ["logo"], logoRemoved: true },
          });
          return { removed: true };
        }
        const existing = await tx.query.sellerProfiles.findFirst({
          where: {
            id: { eq: params.sellerProfileId },
            organizationId: { eq: owner.organizationId },
            archivedAt: { isNull: true },
          },
          columns: { id: true },
        });
        return existing === undefined ? null : { removed: false };
      }),
    );
    if (removed === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: "seller_profile_not_found",
          message: "Seller profile not found",
        }),
      );
    }
    await pruneSellerLogos({
      ...owner,
      readCurrent: readSellerLogoKey(safeDb, owner),
      through: cutoff,
    });
    return Result.ok(removed);
  },
);
