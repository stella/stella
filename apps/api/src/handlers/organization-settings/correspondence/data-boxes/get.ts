import { Result } from "better-result";
import { eq } from "drizzle-orm";

import type { OrganizationDataBoxesResponse } from "@stll/api-contract/data-box";

import { organizationSettings } from "@/api/db/schema";
import { OTHER_ORGANIZATION_SETTINGS_COLUMNS } from "@/api/handlers/organization-settings/other-settings-columns";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

type OrganizationSettingsRow = typeof organizationSettings.$inferSelect;

const DATA_BOX_SETTINGS_COLUMNS = {
  dataBoxIds: organizationSettings.dataBoxIds,
};

const UNPROJECTED_DATA_BOX_SETTINGS_COLUMNS = [
  ...OTHER_ORGANIZATION_SETTINGS_COLUMNS,
  "letterheadDocx", // Stationery belongs to letterhead settings.
  "letterheadRevision", // Stationery belongs to letterhead settings.
] as const satisfies readonly (keyof OrganizationSettingsRow)[];

type MissingDataBoxSettingsColumn = UnprojectedColumns<
  OrganizationSettingsRow,
  typeof DATA_BOX_SETTINGS_COLUMNS,
  (typeof UNPROJECTED_DATA_BOX_SETTINGS_COLUMNS)[number]
>;
type UnexpectedDataBoxSettingsColumn = UnbackedProjectionKeys<
  OrganizationSettingsRow,
  typeof DATA_BOX_SETTINGS_COLUMNS,
  (typeof UNPROJECTED_DATA_BOX_SETTINGS_COLUMNS)[number]
>;
true satisfies MissingDataBoxSettingsColumn extends never ? true : never;
true satisfies UnexpectedDataBoxSettingsColumn extends never ? true : never;

const EMPTY_DATA_BOX_IDS: string[] = [];

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Read the organization's own data-box IDs (seven lowercase letters or digits). A filed data-box message sent from one of them is outgoing, one sent to them incoming; any other is incoming with directionBasis unknown.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "correspondence",
    consumesServices: false,
  },
  access: "read",
} satisfies HandlerConfig;

const getOrganizationDataBoxes = createSafeRootHandler(
  config,
  async function* ({ safeDb, session }) {
    const boxIds = yield* Result.await(
      safeDb(async (tx) => {
        const [settings] = await tx
          .select(DATA_BOX_SETTINGS_COLUMNS)
          .from(organizationSettings)
          .where(
            eq(
              organizationSettings.organizationId,
              session.activeOrganizationId,
            ),
          )
          .limit(1);
        return settings?.dataBoxIds ?? EMPTY_DATA_BOX_IDS;
      }),
    );
    return Result.ok({ boxIds } satisfies OrganizationDataBoxesResponse);
  },
);

export default getOrganizationDataBoxes;
