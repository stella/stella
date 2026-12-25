import type { ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

/** The page a review was opened from. */
export type ReviewOrigin = "billing" | "skill";

type SkillReviewHeaderProps = {
  /** The decision; stays in sight whatever is scrolled. */
  children?: ReactNode;
  name: string;
  /** Where the review was opened from, and where it returns to. */
  origin: ReviewOrigin;
  skillId: string;
};

/** The skill under review, the way back to it, and the decision. */
export const SkillReviewHeader = ({
  children,
  name,
  origin,
  skillId,
}: SkillReviewHeaderProps) => {
  const t = useTranslations();
  const back = t("common.back");
  return (
    <div className="flex shrink-0 items-center gap-2 border-b px-3 py-2">
      <Button
        aria-label={back}
        render={
          origin === "billing" ? (
            <Link to="/settings/organization/billing" />
          ) : (
            <Link params={{ skillId }} to="/knowledge/tools/skills/$skillId" />
          )
        }
        size="icon-sm"
        variant="ghost"
      >
        <DirectionalIcon icon={ArrowLeftIcon} />
      </Button>
      <Heading className="min-w-0 flex-1" level={1} variant="section">
        <TruncatedText>{name}</TruncatedText>
      </Heading>
      {children}
    </div>
  );
};
