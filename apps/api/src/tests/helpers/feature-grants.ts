import type { env } from "@/api/env";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createFeatureAccessSnapshot,
  decideFeatureAccess,
} from "@/api/lib/feature-access/policy";
import { featurePrerequisiteClosure } from "@/api/lib/feature-access/prerequisites";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";
import type { FeatureId } from "@/api/lib/feature-access/registry";

/**
 * Organization grants for the named features and every prerequisite they
 * require, so a fixture cannot enable a feature whose prerequisite is absent.
 * Typed as the env setting itself, so a fixture can install it directly.
 */
export const organizationFeatureGrants = (
  organizationId: string,
  featureIds: readonly FeatureId[],
): typeof env.API_FEATURE_ACCESS_GRANTS =>
  Object.fromEntries(
    [
      ...new Set(
        featureIds.flatMap((featureId) => [
          ...featurePrerequisiteClosure(FEATURE_REGISTRY, featureId),
        ]),
      ),
    ].map((featureId) => [
      featureId,
      [{ type: "organization", organizationId }],
    ]),
  );

type FeatureSnapshotPrincipal = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/**
 * One member's access to the named features, whatever the deployment switches
 * say, so a fixture needs no process-wide setting.
 */
export const organizationFeatureSnapshot = (
  principal: FeatureSnapshotPrincipal,
  featureIds: readonly FeatureId[],
) => {
  const grants = organizationFeatureGrants(
    principal.organizationId,
    featureIds,
  );
  return createFeatureAccessSnapshot({
    ...principal,
    decisions: new Map(
      featureIds.map((featureId) => [
        featureId,
        decideFeatureAccess({
          ...principal,
          featureId,
          registry: FEATURE_REGISTRY,
          grants,
          membership: true,
          user: {
            email: `${principal.userId}@example.test`,
            emailVerified: true,
          },
        }),
      ]),
    ),
  });
};
