import { Result } from "better-result";

import { createMembershipScopedDb } from "@/api/db/scoped";
import type { SafeId } from "@/api/lib/branded-types";
import { buildFeatureAccessSnapshot } from "@/api/lib/feature-access/snapshot";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  claimFixtureDeviceProof,
  createDesktopDeviceSigner,
} from "@/api/tests/helpers/desktop-device-proof";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const CREDENTIAL = "desktop-time-fixture";

const DESKTOP_TIME_FEATURES = ["time-billing", "activity-timeline"] as const;
type DesktopTimeFeature = (typeof DESKTOP_TIME_FEATURES)[number];

export type DesktopTimeAccountOptions = {
  database: TestDatabase;
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  /** What the member turned on; everything desktop time needs by default. */
  features?: readonly DesktopTimeFeature[] | undefined;
  emailVerified?: boolean | undefined;
  memberRole?: AuthorizedMemberRole | undefined;
};

/**
 * Signs a member in on a linked desktop. The device credential is the only
 * stand-in: the database answers with the member's own access.
 */
export const desktopTimeAccount =
  ({
    database,
    organizationId,
    userId,
    features = DESKTOP_TIME_FEATURES,
    emailVerified = true,
    memberRole = sessionMemberRole("member"),
  }: DesktopTimeAccountOptions) =>
  async (request: Request) => {
    const device = await createDesktopDeviceSigner();
    return Result.ok({
      featureAccessSnapshot: buildFeatureAccessSnapshot({
        organizationId,
        userId,
        identity: { email: `${userId}@example.test`, emailVerified },
        enrolments: features.map((featureId) => ({
          featureId,
          organizationId,
          userId,
        })),
      }),
      consumedProof: await claimFixtureDeviceProof({
        request: await device.signRequest({ request, credential: CREDENTIAL }),
        deviceJkt: device.deviceJkt,
        keyId: "linked-desktop",
        credential: CREDENTIAL,
      }),
      organizationId,
      userId,
      keyId: "linked-desktop",
      memberRole,
      scopedDb: driverScopedDb(
        createMembershipScopedDb(database, {
          organizationId,
          userId,
          serverValidatedWorkspaceIds: [],
        }),
      ),
    });
  };
