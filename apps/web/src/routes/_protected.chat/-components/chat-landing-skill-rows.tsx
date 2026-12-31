import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { LandingEmpty, LandingItemText } from "@stll/ui/landing";
import { SkillMark } from "@stll/ui/skill-mark";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import type {
  SuggestedSkill,
  SuggestedSkills,
} from "@/lib/prompts/use-suggested-skills";
import { LandingQueryFeedback } from "@/routes/_protected.chat/-components/landing-query-feedback";
import { SkillAuthorAvatar } from "@/routes/_protected.chat/-components/skill-author";
import { SkillPreviewCard } from "@/routes/_protected.chat/-components/skill-preview-card";

type ChatLandingSkillRowsProps = {
  onSelect: (skill: SuggestedSkill) => void;
  suggestions: SuggestedSkills;
};

/**
 * The chat home's skills column: placeholder rows until the skills are read,
 * then the suggestions, or the empty line only once there are truly none.
 */
export const ChatLandingSkillRows = ({
  onSelect,
  suggestions,
}: ChatLandingSkillRowsProps) => {
  const t = useTranslations();
  switch (suggestions.type) {
    case "pending":
      return <LandingQueryFeedback view={suggestions} />;
    case "error":
      return <QueryViewFeedback view={suggestions.feedback} />;
    case "loaded":
      return (
        <>
          <QueryViewFeedback view={suggestions.feedback} />
          {suggestions.skills.length > 0 ? (
            suggestions.skills.map((skill) => (
              <SuggestedSkillRow
                key={skill.id}
                onSelect={() => onSelect(skill)}
                skill={skill}
              />
            ))
          ) : (
            <LandingEmpty>{t("chat.landing.noSkills")}</LandingEmpty>
          )}
        </>
      );
    default:
      suggestions satisfies never;
      return panic("Unhandled suggested skills state");
  }
};

type SuggestedSkillRowProps = {
  onSelect: () => void;
  skill: SuggestedSkill;
};

/**
 * A suggested skill, signed on the right by its author: the member who last
 * edited it, or stella for a built-in or unedited bundled skill. An author
 * the data cannot name (a former member, a system write) shows nothing.
 * Its card shows the full text, so the row opens no hint of its own.
 */
const SuggestedSkillRow = ({ onSelect, skill }: SuggestedSkillRowProps) => (
  <SkillPreviewCard
    description={skill.description}
    icon={skill.icon}
    lastChange={skill.lastChange}
    name={skill.name}
    usage={skill.usage}
  >
    <Button
      className="group/row group flex w-full"
      onClick={onSelect}
      variant="plain"
    >
      {/* The landing row's inset, gap and hover tint, so the row lines up and
          lights like the matter and thread links beside it. */}
      <span className="group-hover/row:bg-muted-subtle flex w-full items-center gap-3 rounded-md px-2 py-1.5">
        <span className="min-w-0 flex-1">
          <LandingItemText
            hint={false}
            icon={<SkillMark icon={skill.icon} size={16} />}
            meta={skill.description}
            title={skill.name}
          />
        </span>
        <SkillAuthorAvatar author={skill.lastChange} />
      </span>
    </Button>
  </SkillPreviewCard>
);
