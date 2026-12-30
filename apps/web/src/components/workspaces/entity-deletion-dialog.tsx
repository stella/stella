import { useMountEffect } from "@stll/ui/effects";

import { useEndingText } from "@/components/workspaces/ending-text-question";
import { RowDeleteDialog } from "@/components/workspaces/row-delete-dialog";
import { useEntityDeletionStore } from "@/lib/workspaces/entity-deletion-store";
import type { EntityDeletionRequest } from "@/lib/workspaces/entity-deletion-store";
import { useDeleteEntities } from "@/lib/workspaces/mutations/entities";

/**
 * The one question before items of a matter are deleted, wherever that was
 * asked for. Mounted once per shell, above the lists and the sidebar.
 */
export const EntityDeletionDialog = () => {
  const request = useEntityDeletionStore((state) => state.requests.at(0));
  const close = useEntityDeletionStore((state) => state.close);
  const clear = useEntityDeletionStore((state) => state.clear);
  // A question belongs to the person signed in here.
  useMountEffect(() => clear);
  if (request === undefined) {
    return null;
  }
  return (
    <EntityDeletionQuestion
      key={request.id}
      onClose={() => close(request.id)}
      request={request}
    />
  );
};

type EntityDeletionQuestionProps = {
  request: EntityDeletionRequest;
  onClose: () => void;
};

const EntityDeletionQuestion = ({
  request: { workspaceId, entityIds, name, askedAgain = false, returnFocus },
  onClose,
}: EntityDeletionQuestionProps) => {
  const deleteEntities = useDeleteEntities();
  const endingText = useEndingText({
    workspaceId,
    target: { type: "items", entityIds },
  });
  return (
    <RowDeleteDialog
      askedAgain={askedAgain}
      endingText={endingText}
      finalFocus={returnFocus}
      isBulk={name === null}
      name={name ?? ""}
      onConfirm={(confirmedUnsavedText) =>
        deleteEntities({
          workspaceId,
          entityIds: [...entityIds],
          name,
          confirmedUnsavedText,
        })
      }
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
      open
      selectedCount={entityIds.length}
    />
  );
};
