import { useMatch } from "@tanstack/react-router";

import {
  type ActiveSkillChatContext,
  skillEditorChatSkill,
} from "@/components/inspector/inspector-active-skill";
import { useSkillView } from "@/components/inspector/skill-history/use-skill-view";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/**
 * The organization skill the main view's editor shows, named as its own
 * new-chat button names it; `undefined` on every other route and until the
 * skill's detail (the editor's own query) has loaded.
 */
export const useMainSkill = (): ActiveSkillChatContext | undefined => {
  const skillId = useMatch({
    from: "/knowledge/tools_/skills/$skillId",
    shouldThrow: false,
    select: (match) => match.params.skillId,
  });
  const { access, detail, missing } = useSkillView({ skillId });
  const detailView = missing ?? queryView(detail);
  useQueryViewError(detailView, "useMainSkill:query");
  if (skillId === undefined || detailView.type !== "items") {
    return undefined;
  }
  return skillEditorChatSkill({
    access,
    name: detailView.items.name,
    skillId,
    slug: detailView.items.slug,
  });
};
