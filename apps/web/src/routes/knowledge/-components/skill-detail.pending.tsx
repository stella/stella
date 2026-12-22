import { FaceLabelPending, SelectTriggerFace } from "@stll/ui/control-face";

import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { PendingText } from "@/components/pending-text";

/** The editor's files while the skill is read. */
export const SkillFilesPending = () => (
  <FileTreeRowPending nameClassName="w-16" />
);

/** A skill's editor before the skill has been read. */
export const SkillDetailPending = () => (
  <div aria-hidden="true" className="flex min-h-0 w-full flex-1 flex-col">
    {/* A phone keeps the skill's controls in a row of their own. */}
    <div
      className="flex justify-end border-b px-4 py-1.5 md:hidden"
      data-slot="skill-editor-identity"
    >
      <SelectTriggerFace className="h-8 w-fit sm:h-7">
        <PendingText barClassName="w-16" id="organization.aiConfig.configure" />
      </SelectTriggerFace>
    </div>
    <div className="min-h-0 flex-1">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-6 py-5">
        <div data-slot="skill-editor-instructions">
          <div className="overflow-hidden rounded-xl border">
            <div className="flex min-h-10 items-center border-b px-3 py-1">
              <FaceLabelPending className="w-20" />
            </div>
            <p className="text-foreground-placeholder border-b px-6 py-3 text-sm leading-relaxed">
              <PendingText barClassName="w-48" id="common.description" />
            </p>
            <div className="p-4">
              <SkillFilesPending />
            </div>
          </div>
        </div>
        <div className="overflow-hidden rounded-xl border">
          <div className="flex items-center border-b px-3 py-2">
            <span data-slot="skill-editor-files">
              <FaceLabelPending className="w-16" />
            </span>
          </div>
          <div className="p-2">
            <SkillFilesPending />
          </div>
        </div>
      </div>
    </div>
  </div>
);
