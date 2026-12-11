/**
 * What the link API answers about a document's SharePoint link, and its one
 * refusal for a document that has none.
 */
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import type { DocumentLink } from "@/api/handlers/sharepoint/file-links";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const documentLinkView = ({
  entityId,
  driveId,
  itemId,
  webUrl,
  mode,
  syncUserId,
  status,
  seenAt,
  observedAt,
  failureCode,
}: DocumentLink) => ({
  entityId,
  driveId,
  itemId,
  webUrl,
  mode,
  /** The member who keeps a synced link up to date; null when nobody does. */
  syncUserId,
  status,
  seenAt,
  observedAt,
  failureCode,
});

export const notLinkedError = () =>
  new HandlerError({
    status: 404,
    code: SHAREPOINT_REFUSAL_CODE.notLinked,
    message: "The document is not linked to a SharePoint file",
    hint: "Import the file with sharepoint.imports.create to link it.",
  });
