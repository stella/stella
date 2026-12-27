import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlayIcon } from "@stll/ui/icons";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { useIsMobile } from "@stll/ui/use-mobile";
import { cn } from "@stll/ui/utils";

import { SkillReviewMenu } from "@/components/inspector/skill-history/skill-review-panel";
import type { SkillBodyReview } from "@/components/inspector/skill-history/use-skill-body-review";

import { SKILL_EDITOR_WIDTH_CLASS } from "./skill-page-shape";

type SkillPageToolsProps = {
  onPreview: () => void;
  onSelectView: (view: string) => void;
  review: SkillBodyReview;
  /** The view of the skill on screen, one of `views`. */
  view: string;
  views: readonly { label: string; value: string }[];
};

/**
 * What can be done with the skill's text, in a row above it: its other views,
 * its proposals and a chat to try it in. The page's top bar stays the same
 * whether the text is open or not.
 */
export const SkillPageTools = ({
  onPreview,
  onSelectView,
  review,
  view,
  views,
}: SkillPageToolsProps) => {
  const t = useTranslations();
  const isPhone = useIsMobile();
  return (
    <div
      className={cn(
        "mx-auto flex w-full items-center gap-1 pt-5",
        SKILL_EDITOR_WIDTH_CLASS,
      )}
      data-slot="skill-page-tools"
    >
      <Select
        onValueChange={(next) => {
          if (next !== null) {
            onSelectView(next);
          }
        }}
        value={view}
      >
        <SelectTrigger
          aria-label={t("organization.aiConfig.configure")}
          className="me-auto w-fit min-w-0"
          size="sm"
        >
          <SelectValue>
            {views.find(({ value }) => value === view)?.label}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {views.map(({ label, value }) => (
            <SelectItem key={value} value={value}>
              {label}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
      {/* On a phone the proposals open from the "…" menu. */}
      {!isPhone && <SkillReviewMenu compact={false} review={review} />}
      <Button onClick={onPreview} size="sm" variant="outline">
        <PlayIcon className="size-3.5" />
        {t("common.preview")}
      </Button>
    </div>
  );
};
