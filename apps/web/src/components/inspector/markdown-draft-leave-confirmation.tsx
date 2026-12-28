import {
  endMarkdownDraftLeave,
  useMarkdownDraftLeave,
} from "@/components/inspector/markdown-drafts";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";

/**
 * Asks before a closed tab drops unsaved Markdown text. Moving inside the app
 * keeps the tab and its text, so it goes on without a question. The text asks
 * by itself before the page goes (`markdown-drafts.ts`).
 */
export const MarkdownDraftLeaveConfirmation = () => {
  const leave = useMarkdownDraftLeave();
  return (
    <UnsavedWorkDialog
      blocker={
        leave.type === "idle"
          ? { status: "idle" }
          : {
              status: "blocked",
              proceed: () => {
                // The next file of a group may ask again.
                endMarkdownDraftLeave();
                leave.proceed();
              },
              reset: endMarkdownDraftLeave,
            }
      }
    />
  );
};
