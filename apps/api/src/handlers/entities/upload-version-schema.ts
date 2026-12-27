import * as v from "valibot";

import { fileSchema, resourceIdSchema } from "@/api/lib/custom-schema";
import { FILE_SIZE_LIMIT_BYTES } from "@/api/lib/limits";

export const uploadVersionBodySchema = v.object({
  entityId: resourceIdSchema("entity"),
  expectedFieldId: resourceIdSchema("field", {
    description:
      "Field ID of the file the edit was made from. The upload is refused " +
      "with version_conflict once the document holds another file.",
  }),
  file: fileSchema({ maxBytes: FILE_SIZE_LIMIT_BYTES.multipartDocument }),
});
