import {
  endMarkdownDraftLeave,
  useMarkdownDraftLeave,
  useMarkdownDraftTabIds,
} from "@/components/inspector/markdown-drafts";
import { UnsavedWorkDialog } from "@/components/unsaved-work-dialog";
import { useUnsavedWork } from "@/hooks/use-unsaved-work";

/**
 * Asks before a closed tab or a left page drops unsaved Markdown text. Moving
 * inside the app keeps the tab and its text, so it goes on without a question.
 */
export const MarkdownDraftLeaveConfirmation = () => {
  const leave = useMarkdownDraftLeave();
  useUnsavedWork({
    surface: "markdown-file",
    guard: "unload",
    isDirty: useMarkdownDraftTabIds().length > 0,
  });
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
