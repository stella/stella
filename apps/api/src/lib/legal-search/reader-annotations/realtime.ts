import { RESOURCE_TYPE } from "@stll/api-contract";
import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";

import type { SafeId } from "@/api/lib/branded-types";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";

type AnnotationChange = {
  /** The matter the mark lies in; none on public law and library editions. */
  workspaceId: SafeId<"workspace"> | null;
  /** Who could see the mark before the write and who can see it after. */
  visibilities: readonly ReaderAnnotationVisibility[];
};

/**
 * Tells the open pages of a matter that a mark its members can see changed.
 * Every write of marks calls it beside the write, inside its transaction: it
 * goes out once that commits. A mark that was private and stays private
 * concerns its author alone and is not announced.
 */
export const announceAnnotationChange = ({
  visibilities,
  workspaceId,
}: AnnotationChange): void => {
  if (workspaceId === null || !visibilities.includes("shared")) {
    return;
  }
  broadcastWorkspaceResourceSetUpdated(
    workspaceId,
    RESOURCE_TYPE.LEGAL_READER_ANNOTATION,
  );
};
