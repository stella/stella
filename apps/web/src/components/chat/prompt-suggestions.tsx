import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type { PromptSuggestion } from "@/lib/prompts/types";

type PromptSuggestionsProps = {
  prompts: readonly PromptSuggestion[];
  onSelect: (prompt: PromptSuggestion) => void;
  className?: string;
};

export const PromptSuggestions = ({
  prompts,
  onSelect,
  className,
}: PromptSuggestionsProps) => {
  const t = useTranslations();

  if (prompts.length === 0) {
    return null;
  }

  return (
    <div
      className={cn("flex w-full flex-col items-start gap-2", className)}
      data-slot="prompt-suggestions"
    >
      <p className="text-muted-foreground text-sm">
        {t("chat.prompts.tryOne")}
      </p>
      <div className="divide-border flex w-full flex-col items-stretch divide-y">
        {prompts.map((prompt) => {
          const { id, name } = prompt.type === "skill" ? prompt.skill : prompt;
          return (
            <Button
              className="group"
              key={id}
              onClick={() => onSelect(prompt)}
              variant="plain"
            >
              <span className="group-hover:bg-muted-subtle flex w-full gap-3 py-3 text-start">
                {prompt.type === "skill" && (
                  <SkillMark
                    className="mt-0.5"
                    icon={prompt.skill.icon}
                    size={20}
                  />
                )}
                <span className="min-w-0 flex-1">
                  <span className="text-foreground block text-sm leading-5 font-medium">
                    {name}
                  </span>
                  <TruncatedText
                    className="text-muted-foreground text-sm leading-5"
                    lines={2}
                  >
                    {prompt.type === "skill"
                      ? prompt.skill.description
                      : prompt.body}
                  </TruncatedText>
                </span>
              </span>
            </Button>
          );
        })}
      </div>
    </div>
  );
};
