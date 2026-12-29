import {
  endTabDraftLeave,
  useTabDraftLeave,
} from "@/components/inspector/tab-drafts";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";

/**
 * Asks before a closed tab drops unsaved text. Moving inside the app
 * keeps the tab and its text, so it goes on without a question. The text asks
 * by itself before the page goes (`tab-drafts.ts`).
 */
export const TabDraftLeaveConfirmation = () => {
  const leave = useTabDraftLeave();
  return (
    <UnsavedWorkDialog
      blocker={
        leave.type === "idle"
          ? { status: "idle" }
          : {
              status: "blocked",
              proceed: () => {
                // The next file of a group may ask again.
                endTabDraftLeave();
                leave.proceed();
              },
              reset: endTabDraftLeave,
            }
      }
    />
  );
};
