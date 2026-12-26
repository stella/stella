import * as v from "valibot";

import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";

import { getCoreTranslator } from "@/i18n/i18n-store";
import { requiredTrimmedStringSchema } from "@/lib/schema";

export const getOrganizationSchema = () => {
  const t = getCoreTranslator();

  return v.strictObject({
    name: v.pipe(
      requiredTrimmedStringSchema(t("validation.organizationNameRequired")),
      v.maxLength(ORGANIZATION_NAME_MAX_LENGTH),
    ),
  });
};
