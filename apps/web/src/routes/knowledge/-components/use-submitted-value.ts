import { useState } from "react";

import type { FieldSaveTarget } from "@/routes/knowledge/-components/use-last-field-save";
import { useLastFieldSave } from "@/routes/knowledge/-components/use-last-field-save";

/**
 * A field that saves on commit, between the save and the refresh that brings
 * it back. It is the person's last submitted value until then, so the next
 * edit starts from, and is compared with, what they last chose rather than an
 * older stored value, also when the view was closed and opened meanwhile. A
 * refused save returns to the stored value.
 */
export const useSubmittedValue = (
  stored: string | null,
  target: FieldSaveTarget,
) => {
  const { last } = useLastFieldSave(target);
  const settledId = last !== null && last.status !== "pending" ? last.id : null;
  // A save waits for its refresh, so a view opened after it has read it.
  const [supersededId, setSupersededId] = useState(settledId);
  const [delivered, setDelivered] = useState(stored);
  if (delivered !== stored) {
    setDelivered(stored);
    // A value read between two saves is not the last word yet.
    if (settledId !== null) {
      setSupersededId(settledId);
    }
  }
  return last === null || last.status === "refused" || last.id === supersededId
    ? stored
    : last.value;
};
