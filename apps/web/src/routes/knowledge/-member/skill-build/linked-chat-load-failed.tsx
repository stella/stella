import { useDeclineInspectorPane } from "@/components/inspector/route-inspector-entry";
import { SkillBuildLoadFailed } from "@/routes/knowledge/-member/skill-build/skill-build-load-failed";

/** The chat was not read, so none opens beside the page until a retry. */
export const LinkedChatLoadFailed = ({ onRetry }: { onRetry: () => void }) => {
  useDeclineInspectorPane();
  return (
    <SkillBuildLoadFailed
      className="mx-auto w-full max-w-4xl px-6 py-5"
      onRetry={onRetry}
    />
  );
};
