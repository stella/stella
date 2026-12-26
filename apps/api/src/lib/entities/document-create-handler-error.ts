import { DOCUMENT_TOO_LARGE_ERROR_CODE } from "@stll/api-contract";

import {
  documentWriteRefusalHandlerError,
  DocumentWriteRefusedError,
} from "@/api/lib/entities/authorize-document-write";
import { HandlerError, unreachable } from "@/api/lib/errors/tagged-errors";
import {
  OrganizationFileUsageError,
  organizationFileUsageHandlerError,
} from "@/api/lib/files/organization-file-usage";

/** A refused document creation as a request that saves a file answers it. */
export const documentCreateHandlerError = (
  error:
    | { _tag: "DocumentTooLargeError" }
    | { _tag: "EntityLimitError" }
    | { _tag: "InvalidParentError" }
    | { _tag: "MissingFilePropertyError" }
    | DocumentWriteRefusedError
    | OrganizationFileUsageError,
): HandlerError => {
  if (error instanceof OrganizationFileUsageError) {
    return organizationFileUsageHandlerError(error);
  }
  if (DocumentWriteRefusedError.is(error)) {
    return documentWriteRefusalHandlerError(error);
  }
  switch (error._tag) {
    case "DocumentTooLargeError":
      return new HandlerError({
        status: 413,
        code: DOCUMENT_TOO_LARGE_ERROR_CODE,
        message: "The file exceeds the document size limit",
      });
    case "EntityLimitError":
      return new HandlerError({
        status: 409,
        code: "entity_limit_reached",
        message: "The target matter has reached its document limit",
      });
    case "InvalidParentError":
      return new HandlerError({
        status: 404,
        code: "folder_not_found",
        message: "The target folder was not found",
      });
    case "MissingFilePropertyError":
      return new HandlerError({
        status: 422,
        code: "matter_cannot_store_documents",
        message: "The target matter cannot store documents",
      });
    default:
      return unreachable("Unhandled document create error");
  }
};
