import type { SafeId } from "@/api/lib/branded-types";
import type { LinkedWriteClearance } from "@/api/lib/entity-versions/linked-write";
import type { FileVersionWritePolicy } from "@/api/lib/entity-versions/write-file-version";

type AutomaticEdit = Extract<
  FileVersionWritePolicy,
  { type: "automatic-docx-edit" }
>;

// Compile-only: no function in this file is invoked.
export const automaticEditsNeedAClearance = (
  target: Omit<AutomaticEdit, "type" | "linkedWrite">,
  clearance: LinkedWriteClearance,
) => {
  const cleared: FileVersionWritePolicy = {
    type: "automatic-docx-edit",
    ...target,
    linkedWrite: clearance,
  };
  // @ts-expect-error An automatic edit is written only with a clearance.
  const uncleared: FileVersionWritePolicy = {
    type: "automatic-docx-edit",
    ...target,
  };
  const forged: FileVersionWritePolicy = {
    type: "automatic-docx-edit",
    ...target,
    // @ts-expect-error An object literal cannot stand in for a clearance.
    linkedWrite: { type: "unlinked" },
  };
  const versionId: SafeId<"entityVersion"> = target.expectedCurrentVersionId;
  return { cleared, uncleared, forged, versionId };
};
