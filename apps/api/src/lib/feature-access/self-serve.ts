import { SELF_SERVE_FEATURE_IDS } from "@stll/api-contract/feature-enrolments";
import type { SelfServeFeatureId } from "@stll/api-contract/feature-enrolments";

import { featurePrerequisiteClosure } from "@/api/lib/feature-access/prerequisites";
import { FEATURE_REGISTRY } from "@/api/lib/feature-access/registry";

// The registry requires a self-serve feature's prerequisites to be self-serve,
// so filtering the self-serve list by a closure loses no prerequisite.

/** The features a member must have turned on before this one, transitively. */
export const selfServePrerequisites = (
  featureId: SelfServeFeatureId,
): SelfServeFeatureId[] => {
  const closure = featurePrerequisiteClosure(FEATURE_REGISTRY, featureId);
  return SELF_SERVE_FEATURE_IDS.filter(
    (id) => id !== featureId && closure.has(id),
  );
};

/** The features that require this one, which stop when it is turned off. */
export const selfServeDependants = (
  featureId: SelfServeFeatureId,
): SelfServeFeatureId[] =>
  SELF_SERVE_FEATURE_IDS.filter(
    (id) =>
      id !== featureId &&
      featurePrerequisiteClosure(FEATURE_REGISTRY, id).has(featureId),
  );
