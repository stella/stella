import { useTranslations } from "use-intl";

import { ScrollArea } from "@stll/ui/scroll-area";

import { CopyControl } from "@/components/copy-control";
import { useTabDrafts } from "@/components/inspector/tab-drafts";
import type { TabDraft } from "@/components/inspector/tab-drafts";

const textsOf = ({ name, comment, commentEdits, workflowReason }: TabDraft) =>
  [
    name?.text,
    comment?.content.body,
    ...Object.values(commentEdits ?? {}).map(({ content }) => content.body),
    workflowReason?.text,
  ].filter((text) => text !== undefined && text !== "");

/** What was typed into a task that is gone, to take along. */
export const UnsavedTaskText = ({ taskId }: { taskId: string }) => {
  const t = useTranslations();
  const draft = useTabDrafts((drafts) => drafts[taskId]);
  const text = draft === undefined ? "" : textsOf(draft).join("\n\n");
  return text === "" ? null : (
    <div className="flex min-h-0 flex-col items-start gap-3 p-4">
      <ScrollArea axis="vertical" className="h-auto min-h-0 w-full">
        <p className="text-sm wrap-anywhere whitespace-pre-wrap">{text}</p>
      </ScrollArea>
      <CopyControl
        label={t("knowledge.agentSkills.textConflict.copyText")}
        size="xs"
        text={text}
        variant="outline"
      />
    </div>
  );
};
