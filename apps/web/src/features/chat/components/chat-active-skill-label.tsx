import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { ActiveSkillChatContext } from "@/components/inspector/inspector-active-skill";
import { useSkillIconOf, useSkillLabel } from "@/lib/knowledge/built-in-skills";

/** The skill a chat runs with, shown beside its matter picker. */
export const ChatActiveSkillLabel = ({
  skill,
}: {
  skill: ActiveSkillChatContext;
}) => {
  const skillLabel = useSkillLabel();
  const iconOf = useSkillIconOf();
  return (
    <span className="text-muted-foreground text-2xs inline-flex max-w-[32em] min-w-0 shrink items-center gap-1 px-1.5 py-0.5 @max-xl/composer-status:max-w-[180px]">
      <SkillMark icon={iconOf(skill)} size={16} />
      <TruncatedText dir="auto">{skillLabel(skill)}</TruncatedText>
    </span>
  );
};
