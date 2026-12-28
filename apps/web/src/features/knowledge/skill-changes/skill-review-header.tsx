import type { ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { PageBackBar } from "@/components/page-back";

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
  return (
    <PageBackBar
      back={{
        label: t("common.back"),
        link:
          origin === "billing" ? (
            <Link to="/settings/organization/billing" />
          ) : (
            <Link params={{ skillId }} to="/knowledge/tools/skills/$skillId" />
          ),
      }}
      title={name}
    >
      {children !== undefined && (
        <div className="ms-auto flex shrink-0">{children}</div>
      )}
    </PageBackBar>
  );
};
