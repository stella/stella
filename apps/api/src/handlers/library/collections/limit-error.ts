import { LIBRARY_COLLECTION_LIMIT_REACHED_CODE } from "@stll/api-contract/library";

import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/** A create needs room for one more; a move needs the whole tree in one read. */
export const libraryCollectionLimitError = () =>
  new HandlerError({
    status: 409,
    code: LIBRARY_COLLECTION_LIMIT_REACHED_CODE,
    message: `An organization can have at most ${String(LIMITS.libraryCollectionsPerOrganization)} library collections`,
    hint: "Delete a collection you no longer need, then try again.",
  });
