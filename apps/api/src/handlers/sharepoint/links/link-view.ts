/**
 * What the link API answers about a document's SharePoint link, and its one
 * refusal for a document that has none.
 */
import { SHAREPOINT_REFUSAL_CODE } from "@stll/api-contract/sharepoint";

import type { DocumentLink } from "@/api/handlers/sharepoint/file-links";
import { lastCheckOf } from "@/api/handlers/sharepoint/sync/link-observation";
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
  checkFailures,
  syncedVersionId,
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
  /** `missed`: `status` is what an earlier check found, and may be out of date. */
  lastCheck: lastCheckOf(checkFailures),
  /**
   * The document version SharePoint's file holds, as far as this side knows;
   * null when none does. A current version other than this one is not in
   * SharePoint yet.
   */
  syncedVersionId,
});

export const notLinkedError = () =>
  new HandlerError({
    status: 404,
    code: SHAREPOINT_REFUSAL_CODE.notLinked,
    message: "The document is not linked to a SharePoint file",
    hint: "Import the file with sharepoint.imports.create to link it.",
  });
