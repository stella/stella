import * as v from "valibot";

import { stripInvisibleFormatting } from "@/api/lib/sanitize-filename";

const entityNameSchema = v.pipe(v.string(), v.brand("EntityName"));

export type EntityName = v.InferOutput<typeof entityNameSchema>;

/** Matches the `entities.display_name` column default. */
const NAME_OF_ONLY_FORMATTING = "Untitled";

/**
 * The one way a value becomes `entities.name`. A census test holds every
 * writer of that column to it: `entity-name-writers.test.ts`.
 */
export const normalizeEntityName = (
  name: string,
  { allowEmpty = false }: { allowEmpty?: boolean } = {},
): EntityName => {
  const visibleName = stripInvisibleFormatting(name);
  const storedName =
    allowEmpty && visibleName.trim() === ""
      ? ""
      : visibleName || NAME_OF_ONLY_FORMATTING;
  return v.parse(entityNameSchema, storedName);
};
