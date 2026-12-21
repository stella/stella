import { Result } from "better-result";
import { eq, isNotNull } from "drizzle-orm";

import { organizationSettings } from "@/api/db/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { EMPTY_LETTERHEAD_REVISION } from "@/api/lib/docx-authoring/letterhead-storage";

import { requireInternalMember } from "./common";

export default createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    access: "read",
    description:
      "Check whether this organization has a letterhead. Pass revision to organization-settings.letterhead.delete to remove it. To replace it, upload a DOCX in organization settings.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.standard,
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "organization_admin",
      consumesServices: false,
    },
  },
  async function* ({ safeDb, session, memberRole }) {
    yield* requireInternalMember(memberRole);
    const rows = yield* Result.await(
      safeDb(
        async (tx) =>
          await tx
            .select({
              configured: isNotNull(
                organizationSettings.letterheadDocx,
              ).mapWith(Boolean),
              revision: organizationSettings.letterheadRevision,
            })
            .from(organizationSettings)
            .where(
              eq(
                organizationSettings.organizationId,
                session.activeOrganizationId,
              ),
            )
            .limit(1),
      ),
    );
    return Result.ok(
      rows.at(0) ?? { configured: false, revision: EMPTY_LETTERHEAD_REVISION },
    );
  },
);
