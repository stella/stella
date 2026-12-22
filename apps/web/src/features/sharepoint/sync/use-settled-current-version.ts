import { useIsFetching } from "@tanstack/react-query";

import { useKeyedState } from "@stll/ui/effects";

import {
  type SharepointDocumentRef,
  sharepointLinkOptions,
} from "@/features/sharepoint/sharepoint-queries";
import { entitiesKeys } from "@/lib/workspaces/queries/entities.logic";

import {
  sharepointCurrentVersion,
  sharepointShownCurrentVersion,
} from "./sharepoint-link-status.logic";
import { useSharepointSaveUnderway } from "./sharepoint-save-underway";

const READING = "reading";

type SettledCurrentVersionArgs = SharepointDocumentRef & {
  syncedVersionId: string | null;
  currentVersionId: string | null;
};

/**
 * Where the current version stands, as the page may say it. The version
 * history and the link are read separately, so while either is read again
 * one may be newer than the other: a new "not sent" waits for both.
 */
export const useSettledCurrentVersion = ({
  workspaceId,
  entityId,
  syncedVersionId,
  currentVersionId,
}: SettledCurrentVersionArgs) => {
  const saveUnderway = useSharepointSaveUnderway(entityId);
  const linkReads = useIsFetching({
    queryKey: sharepointLinkOptions({ workspaceId, entityId }).queryKey,
  });
  const versionReads = useIsFetching({
    queryKey: entitiesKeys.versions(workspaceId, entityId),
  });
  const verdict = sharepointCurrentVersion({
    syncedVersionId,
    currentVersionId,
    saveUnderway,
  });
  const reading = linkReads + versionReads > 0;
  // A read starts before its answer changes either side, so the verdict
  // taken when the key turns to "reading" is the one from before.
  const [beforeReads] = useKeyedState(reading ? READING : verdict, verdict);
  return sharepointShownCurrentVersion({ verdict, beforeReads, reading });
};
