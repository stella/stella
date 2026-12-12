// Start the thread binding alongside the DOCX editor chunk so the docked
// overlay can reuse it as soon as the editor loads.
import { useQuery } from "@tanstack/react-query";

import { fileChatThreadOptions } from "@/features/chat/queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";

type FileChatWarmupProps = {
  entityId: string;
  fileFieldId: string;
  workspaceId: string;
};

export const FileChatWarmup = ({
  entityId,
  fileFieldId,
  workspaceId,
}: FileChatWarmupProps) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();

  useQuery(
    fileChatThreadOptions({
      activeOrganizationId,
      key: { entityId, fieldId: fileFieldId, userId, workspaceId },
      // The DOCX surface always wires a live editor ref, so the binding seeds
      // the same sibling cache key the overlay will read there.
      hasDocxEditSurface: true,
    }),
  );
  return null;
};
