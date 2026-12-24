import type { APIRequestContext } from "@playwright/test";
import * as v from "valibot";

import { apiGet } from "./api";

const enrolmentsSchema = v.object({
  features: v.array(v.object({ enrolled: v.boolean(), featureId: v.string() })),
});

/** The features the signed-in person has turned on for themselves. */
export const readEnrolledFeatures = async (
  request: APIRequestContext,
): Promise<string[]> => {
  const { features } = v.parse(
    enrolmentsSchema,
    await apiGet(request, "/organization-settings/feature-enrolments"),
  );
  return features.flatMap(({ enrolled, featureId }) =>
    enrolled ? [featureId] : [],
  );
};
