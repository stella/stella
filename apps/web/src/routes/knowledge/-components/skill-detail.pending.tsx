import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { EllipsisIcon, Maximize2Icon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { SkillBodyPending } from "@/components/inspector/skill-history/skill-body.pending";
import { PendingText } from "@/components/pending-text";
import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import {
  SKILL_DESCRIPTION_CLASS,
  SKILL_EDITOR_CARD_CLASS,
  SKILL_EDITOR_COLUMN_CLASS,
  SKILL_HEADER_CONTROLS_CLASS,
  SKILL_TEXT_INSET_CLASS,
  SkillFileCardHeader,
  SkillInstructionsTitle,
  SkillPhoneHeader,
} from "@/routes/knowledge/-components/skill-page-shape";

/**
 * The menu at the row's end, the one control whose place is known. How far
 * from it the others stand depends on what this skill can be published as.
 */
const HeaderControlsPending = ({ className }: { className?: string }) => (
  <div
    aria-hidden="true"
    className={cn(SKILL_HEADER_CONTROLS_CLASS, className)}
  >
    <ButtonFace className="size-6" size="icon-xs" variant="muted">
      <EllipsisIcon className="size-3.5" />
    </ButtonFace>
  </div>
);

/** A skill's editor before the skill has been read. */
export const SkillDetailPending = () => (
  <div className="flex min-h-0 w-full flex-1 flex-col">
    <SkillPhoneHeader className="md:hidden">
      <HeaderControlsPending />
    </SkillPhoneHeader>
    <ChromeHeaderActions>
      <HeaderControlsPending className="max-md:hidden" />
    </ChromeHeaderActions>
    <div aria-hidden="true" className="min-h-0 flex-1 overflow-hidden">
      <div
        className={cn(
          "mx-auto flex w-full flex-col",
          SKILL_EDITOR_COLUMN_CLASS,
        )}
      >
        <div
          className={SKILL_TEXT_INSET_CLASS}
          data-slot="skill-editor-instructions"
        >
          <div className={SKILL_EDITOR_CARD_CLASS}>
            <SkillFileCardHeader
              action={
                <ButtonFace size="icon-xs" variant="ghost">
                  <Maximize2Icon className="size-3.5" />
                </ButtonFace>
              }
            >
              <SkillInstructionsTitle
                file={<FaceLabelPending className="w-14" />}
              >
                <PendingText
                  barClassName="w-16"
                  id="flows.steps.instructions"
                />
              </SkillInstructionsTitle>
            </SkillFileCardHeader>
            <p className={SKILL_DESCRIPTION_CLASS}>
              <FaceLabelPending className="w-64" />
            </p>
            <SkillBodyPending />
          </div>
        </div>
        <div className={SKILL_EDITOR_CARD_CLASS}>
          <div className="flex items-center border-b px-3 py-2">
            <span
              className="text-foreground flex min-h-7 items-center text-sm font-medium"
              data-slot="skill-editor-files"
            >
              <PendingText barClassName="w-16" id="chat.composerMenu.context" />
            </span>
          </div>
          <div className="p-2">
            <FileTreeRowPending nameClassName="w-16" />
          </div>
        </div>
      </div>
    </div>
  </div>
);
