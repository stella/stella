import { Result } from "better-result";
import { eq, isNotNull } from "drizzle-orm";

import { organizationSettings } from "@/api/db/schema";
import { OTHER_ORGANIZATION_SETTINGS_COLUMNS } from "@/api/handlers/organization-settings/other-settings-columns";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { requireInternalMember } from "@/api/lib/docx-authoring/letterhead-access";
import { EMPTY_LETTERHEAD_REVISION } from "@/api/lib/docx-authoring/letterhead-storage";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type OrganizationSettingsRow = typeof organizationSettings.$inferSelect;
const LETTERHEAD_STATUS_COLUMNS = {
  letterheadDocx: isNotNull(organizationSettings.letterheadDocx).mapWith(
    Boolean,
  ),
  letterheadRevision: organizationSettings.letterheadRevision,
};
const UNPROJECTED_LETTERHEAD_STATUS_COLUMNS = [
  ...OTHER_ORGANIZATION_SETTINGS_COLUMNS,
  "dataBoxIds", // The data-box inventory belongs to correspondence settings.
] as const satisfies readonly (keyof OrganizationSettingsRow)[];

type MissingLetterheadStatusColumn = UnprojectedColumns<
  OrganizationSettingsRow,
  typeof LETTERHEAD_STATUS_COLUMNS,
  (typeof UNPROJECTED_LETTERHEAD_STATUS_COLUMNS)[number]
>;
type UnexpectedLetterheadStatusColumn = UnbackedProjectionKeys<
  OrganizationSettingsRow,
  typeof LETTERHEAD_STATUS_COLUMNS,
  (typeof UNPROJECTED_LETTERHEAD_STATUS_COLUMNS)[number]
>;
true satisfies MissingLetterheadStatusColumn extends never ? true : never;
true satisfies UnexpectedLetterheadStatusColumn extends never ? true : never;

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
            .select(LETTERHEAD_STATUS_COLUMNS)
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
    const status = rows.at(0);
    return Result.ok({
      configured: status?.letterheadDocx ?? false,
      revision: status?.letterheadRevision ?? EMPTY_LETTERHEAD_REVISION,
    });
  },
);
