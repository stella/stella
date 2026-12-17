import { getRouteApi } from "@tanstack/react-router";

import { detached } from "@/lib/detached";
import { SkillEditor } from "@/routes/knowledge/-components/skill-editor";

const skillRoute = getRouteApi("/knowledge/tools_/skills/$skillId");

/** An organization's own skill, opened for editing. */
export function MemberSkillEditorPage({
  organizationId,
  skillId,
}: {
  organizationId: string;
  skillId: string;
}) {
  const proposalId = skillRoute.useSearch({
    select: (search) => search.proposalId,
  });
  const navigate = skillRoute.useNavigate();
  return (
    <SkillEditor
      key={`${organizationId}:${skillId}`}
      proposalNavigation={{
        proposalId,
        select: (id) => {
          detached(
            navigate({
              replace: true,
              search: id === undefined ? {} : { proposalId: id },
            }),
            "skill-history.select-proposal",
          );
        },
      }}
      skillId={skillId}
    />
  );
}
