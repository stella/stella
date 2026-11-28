import * as v from "valibot";

import { narrativeLanguageTagSchema } from "@stll/api-contract/domain-schemas";

export const NARRATIVE_LANGUAGE_MAX_LENGTH = 64;

export const narrativeLanguageSchema = v.nullable(
  v.pipe(
    narrativeLanguageTagSchema,
    v.description("BCP-47 language tag, or null when unspecified"),
  ),
);
