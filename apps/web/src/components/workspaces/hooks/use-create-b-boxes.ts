import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { useAIActionAvailability } from "@/lib/organization/feature-access/capability-actions";
import type { WorkspaceJustification } from "@/lib/types";
import { answerMarksOptions } from "@/lib/workspaces/queries/answer-marks";

type UseCreateBBoxesProps = {
  workspaceId: string;
  justification: WorkspaceJustification;
};

const CREATE_BBOXES_MUTATION_KEY = "create-bounding-boxes";

/** Asks for an answer's marks ahead of its page, one answer at a time. */
export const useCreateBBoxes = ({
  workspaceId,
  justification,
}: UseCreateBBoxesProps) => {
  const queryClient = useQueryClient();
  const canCreate =
    useAIActionAvailability("documents.bounding-boxes", { enabled: true }) ===
    "available";
  const { mutate } = useMutation({
    mutationKey: [CREATE_BBOXES_MUTATION_KEY],
    // The shared read owns the request, its refresh and its failure report.
    mutationFn: async () =>
      await queryClient.query(
        answerMarksOptions(workspaceId, justification.id),
      ),
  });

  return () => {
    if (
      !canCreate ||
      justification.boundingBoxes ||
      queryClient.isMutating({ mutationKey: [CREATE_BBOXES_MUTATION_KEY] }) > 0
    ) {
      return;
    }
    mutate();
  };
};

export const useIsCreatingBBoxes = () =>
  useIsMutating({ mutationKey: [CREATE_BBOXES_MUTATION_KEY] }) > 0;
