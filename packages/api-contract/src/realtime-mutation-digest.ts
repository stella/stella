import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/browser";

const mutationIdSchema = v.pipe(v.string(), v.uuid());

/** Both runtimes hash the validated request UUID before correlating events. */
export const resourceMutationDigest = async (
  mutationId: string,
): Promise<string> => {
  const id = v.parse(mutationIdSchema, mutationId);
  return await sha256Hex(id);
};
