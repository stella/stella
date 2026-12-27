import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import { HEADING_VARIANT_CLASS_NAMES } from "@stll/ui/heading";
import { EllipsisIcon } from "@stll/ui/icons";
import { List, ListItemSkeleton } from "@stll/ui/list-shell";
import { cn } from "@stll/ui/utils";

import { ChromeHeaderActions } from "@/lib/chrome-header-actions";
import {
  SKILL_HEADER_CONTROLS_CLASS,
  SKILL_OVERVIEW_CLASS,
  SKILL_OVERVIEW_ICON_CLASS,
  SKILL_OVERVIEW_TITLE_CLASS,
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

/** A skill's page before the skill has been read. */
export const SkillDetailPending = () => (
  <div className="flex min-h-0 w-full flex-1 flex-col">
    <SkillPhoneHeader className="md:hidden">
      <HeaderControlsPending />
    </SkillPhoneHeader>
    <ChromeHeaderActions>
      <HeaderControlsPending className="max-md:hidden" />
    </ChromeHeaderActions>
    <div aria-hidden="true" className="min-h-0 flex-1 overflow-hidden">
      <div className={SKILL_OVERVIEW_CLASS} data-slot="skill-overview-pending">
        <div className={SKILL_OVERVIEW_TITLE_CLASS}>
          <p className={SKILL_OVERVIEW_ICON_CLASS}>
            <FaceLabelPending className="w-7" />
          </p>
          <p
            className={HEADING_VARIANT_CLASS_NAMES.title}
            data-slot="skill-title"
          >
            <FaceLabelPending className="w-full max-w-96" />
          </p>
        </div>
        <List>
          <ListItemSkeleton index={0} />
          <ListItemSkeleton index={1} />
          <ListItemSkeleton index={2} />
        </List>
      </div>
    </div>
  </div>
);
