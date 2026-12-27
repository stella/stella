import { Heading } from "@stll/ui/heading";

import { PromptSuggestions } from "@/components/chat/prompt-suggestions";
import type { ActiveSkillChatContext } from "@/components/inspector/inspector-active-skill";
import { SkillMark } from "@/components/skill-mark";
import {
  useActiveSkillIntro,
  useSkillIconOf,
} from "@/lib/knowledge/built-in-skills";
import type { PromptSuggestion } from "@/lib/prompts/types";

type ChatActiveSkillIntroProps = {
  skill: ActiveSkillChatContext;
  onSelectPrompt: (prompt: PromptSuggestion) => void;
};

/** What an empty chat says about the skill it runs with. */
export const ChatActiveSkillIntro = ({
  skill,
  onSelectPrompt,
}: ChatActiveSkillIntroProps) => {
  const iconOf = useSkillIconOf();
  const { title, description, prompts } = useActiveSkillIntro(skill);
  return (
    <div
      className="flex w-full flex-col items-center gap-6"
      data-slot="chat-active-skill-intro"
    >
      <div className="flex flex-col items-center gap-2 text-center">
        <SkillMark icon={iconOf(skill)} size={40} />
        <Heading level={2} variant="section" dir="auto">
          {title}
        </Heading>
        {description !== undefined && (
          <p className="text-muted-foreground text-sm text-pretty" dir="auto">
            {description}
          </p>
        )}
      </div>
      <PromptSuggestions onSelect={onSelectPrompt} prompts={prompts} />
    </div>
  );
};
