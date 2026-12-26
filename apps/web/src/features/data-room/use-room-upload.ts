import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";
import { useCreateFileEntities } from "@/lib/workspaces/mutations/use-create-file-entities";

export const useRoomUpload = (
  workspaceId: string,
  parentId: string | null,
  onSubmitted: () => void,
) => {
  const once = useSingleFlight();
  const [pending, enqueue] = useCreateFileEntities(workspaceId);
  const upload = (tree: DroppedFileTree) => {
    detached(
      once.runSettled((settled) => {
        enqueue({ tree, parentId });
        onSubmitted();
        settled();
      }),
      "room.upload",
    );
  };
  return { pending: pending || once.pending, upload };
};
