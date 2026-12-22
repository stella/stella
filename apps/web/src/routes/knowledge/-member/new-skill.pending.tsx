import { InputFace, LabelFace } from "@stll/ui/control-face";

import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { PendingText } from "@/components/pending-text";
import type { PendingTextKey } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";
import { ToolSkillShell } from "@/routes/knowledge/-member/tool-skill.pending";

const FieldPending = ({ label }: { label: PendingTextKey }) => (
  <div className="grid gap-1.5">
    <LabelFace>
      <PendingText barClassName="w-20" id={label} />
    </LabelFace>
    <InputFace />
  </div>
);

const TabPending = ({ id }: { id: PendingTextKey }) => (
  <span className="text-muted-foreground flex flex-1 justify-center">
    <PendingText barClassName="w-14" id={id} />
  </span>
);

/** Under the title, before the chat's build is read: tabs, fields, one file. */
export const SkillBuildPending = () => (
  <div aria-hidden="true">
    <div className="border-b px-6">
      <div className="mx-auto flex h-10 w-full max-w-4xl items-center text-sm font-medium">
        <TabPending id="common.files" />
        <TabPending id="chat.webSearch.sources" />
        <TabPending id="knowledge.agentSkills.create.checks" />
      </div>
    </div>
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-6 py-5">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FieldPending label="common.country" />
        <FieldPending label="knowledge.agentSkills.create.skillLanguage" />
      </div>
      <div className="rounded-xl border p-2">
        <FileTreeRowPending nameClassName="w-16" />
      </div>
    </div>
  </div>
);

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
    <SkillBuildPending />
  </ToolSkillShell>
));
