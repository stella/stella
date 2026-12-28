import type { env } from "@/api/env";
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

/** The decisions a member carries whose organization was granted `features` or
 *  who switched the self-serve ones on. */
export const grantedFeatureSnapshot = (
  principal: { organizationId: string; userId: string },
  features: readonly FeatureId[],
) => {
  const grants = organizationFeatureGrants(principal.organizationId, features);
  return createFeatureAccessSnapshot({
    ...principal,
    decisions: new Map(
      features.map((featureId) => [
        featureId,
        decideFeatureAccess({
          ...principal,
          featureId,
          registry: FEATURE_REGISTRY,
          grants,
          enrolments: features.map((enrolled) => ({
            ...principal,
            featureId: enrolled,
          })),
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
