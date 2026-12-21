import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { ToolSkillShell } from "@/routes/knowledge/-member/tool-skill.pending";

/** The new-skill page before the session is read: its own lines. */
export const NewSkillPending = framePendingView(() => (
  <ToolSkillShell>
    <div aria-hidden="true" className="border-b px-6 py-4">
      <div className="mx-auto flex w-full max-w-4xl items-center gap-4">
        <p className="text-foreground-placeholder flex-1 text-xl font-semibold tracking-tight">
          <PendingText
            barClassName="w-28"
            id="knowledge.agentSkills.newSkill"
          />
        </p>
      </div>
    </div>
    <div
      aria-hidden="true"
      className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-6 py-5"
    >
      <div className="rounded-xl border p-2">
        <FileTreeRowPending nameClassName="w-16" />
      </div>
    </div>
  </ToolSkillShell>
));
