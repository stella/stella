import type { SafeId } from "@/api/lib/branded-types";
import type { DesktopEditFileType } from "@/api/lib/desktop-edit-file-types";
import type { DraftSuggestionsResult } from "@/api/lib/docx/suggestion-draft";

/** Every successful checkpoint, including a replay, supplies the next token. */
export const checkpointReply = ({
  checkpointedAt,
  noop,
  rotatedSessionToken,
  suggestions,
}: {
  checkpointedAt: string;
  noop: boolean;
  rotatedSessionToken: string;
  suggestions: DraftSuggestionsResult;
}) => ({ checkpointedAt, noop, rotatedSessionToken, suggestions });

export const finalizedReply = ({
  entityId,
  fieldId,
  fileType,
  versionId,
  versionNumber,
}: {
  entityId: SafeId<"entity">;
  fieldId: SafeId<"field">;
  fileType: DesktopEditFileType;
  versionId: SafeId<"entityVersion">;
  versionNumber: number;
}) => ({
  outcome: "finalized" as const,
  entityId,
  fieldId,
  fileType,
  versionId,
  versionNumber,
});

export const noChangesReply = () => ({ outcome: "no_changes" as const });
