import { sha256Hex } from "@stll/sha256/bun";
import { stableStringify } from "@stll/stable-stringify";
import type { StableStringifyInput } from "@stll/stable-stringify";
import { uuidV8FromSha256Hex } from "@stll/uuid-codec";

import type { SafeId } from "@/api/lib/branded-types";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";

type SavedTranscript = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  /** The title, the texts and the names the desktop sent. Not the recording:
   *  a save repeated without it still finds its folder. */
  content: StableStringifyInput;
};

/**
 * The ids of what one save files, derived from who saves what where, so that
 * a save repeated after a lost answer finds the folder and documents of the
 * first one. Another text, member or matter has ids of its own.
 */
export const savedTranscriptIds = (saved: SavedTranscript) => {
  const digest = sha256Hex(
    stableStringify({ operation: "dictation.transcript.save", ...saved }),
  );
  const idOf = (part: "cleaned" | "folder" | "transcript") =>
    brandPersistedEntityId(uuidV8FromSha256Hex(sha256Hex(`${digest}:${part}`)));
  return {
    cleaned: idOf("cleaned"),
    folder: idOf("folder"),
    transcript: idOf("transcript"),
  };
};
