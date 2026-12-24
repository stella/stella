import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  splitFrontmatter,
  toEditorMarkdown,
} from "@/components/skill-body-markdown";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillRevisionOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type CommentedText = { frontmatterLength: number; markdown: string };

type SkillCommentTargetProps = {
  children: (text: CommentedText) => ReactNode;
  /** The text open in the editor. */
  open: CommentedText;
  /** The published revision, when the open text is a changed draft of it. */
  publishedRevisionId: string | null;
  skillId: string;
};

/** Comments point into the published text, not into a changed draft. */
export const SkillCommentTarget = ({
  children,
  open,
  publishedRevisionId,
  skillId,
}: SkillCommentTargetProps) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const published = queryView(
    useQuery(
      skillRevisionOptions(
        activeOrganizationId,
        userId,
        skillId,
        publishedRevisionId,
      ),
    ),
  );
  useQueryViewError(published, "SkillCommentTarget:query");
  if (publishedRevisionId === null) {
    return <>{children(open)}</>;
  }
  return (
    <>
      <QueryViewFeedback view={published} />
      {published.type === "items" && (
        <>
          <p className="text-muted-foreground px-6 py-2 text-xs">
            {t("knowledge.agentSkills.publishing.commentsOnPublished")}
          </p>
          {children({
            frontmatterLength: splitFrontmatter(published.items.body)
              .frontmatter.length,
            markdown: toEditorMarkdown(published.items.body),
          })}
        </>
      )}
    </>
  );
};
