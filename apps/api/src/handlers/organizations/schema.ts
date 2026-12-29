import * as v from "valibot";

import { NON_BLANK_TEXT_CHECK } from "@stll/api-contract/non-blank-text";
import { ORGANIZATION_NAME_MAX_LENGTH } from "@stll/api-contract/organization-create";
import { ORGANIZATION_SLUG_RULES } from "@stll/auth-model";

import { displayNameSchema } from "@/api/lib/custom-schema";

export const organizationCreateBodySchema = v.strictObject({
  name: v.pipe(
    displayNameSchema({ maxLength: ORGANIZATION_NAME_MAX_LENGTH }),
    NON_BLANK_TEXT_CHECK,
    v.trim(),
    v.nonEmpty(),
    v.description("Name of the new organization."),
  ),
  slug: v.optional(
    v.pipe(
      v.string(),
      v.trim(),
      v.minLength(ORGANIZATION_SLUG_RULES.minLength),
      v.maxLength(ORGANIZATION_SLUG_RULES.maxLength),
      v.regex(ORGANIZATION_SLUG_RULES.pattern),
      v.description(
        "Optional URL slug. Omit to generate an opaque organization address.",
      ),
    ),
  ),
});
