import { useRef } from "react";

import { getRouteApi, useRouter } from "@tanstack/react-router";

import { detached } from "@/lib/detached";
import { SkillEditor } from "@/routes/knowledge/-components/skill-editor";
import { SkillCitationCheckNotice } from "@/routes/knowledge/-member/skill-citation-check-notice";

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
  const fullScreen = skillRoute.useSearch({
    select: (search) => search.fullScreen === true,
  });
  const navigate = skillRoute.useNavigate();
  const { history } = useRouter();
  // The page that full screen was entered from, while Back still leads to it.
  const enteredFrom = useRef<{ proposalId: string | undefined } | null>(null);
  return (
    <>
      <SkillCitationCheckNotice
        organizationId={organizationId}
        skillId={skillId}
      />
      <SkillEditor
        key={`${organizationId}:${skillId}`}
        fullScreen={{
          active: fullScreen,
          enter: () => {
            enteredFrom.current = { proposalId };
            detached(
              navigate({
                search: (search) => ({ ...search, fullScreen: true }),
              }),
              "skill-editor.enter-full-screen",
            );
          },
          leave: () => {
            const from = enteredFrom.current;
            enteredFrom.current = null;
            if (from !== null && from.proposalId === proposalId) {
              history.back();
              return;
            }
            detached(
              navigate({
                replace: true,
                search: ({ fullScreen: _left, ...search }) => search,
              }),
              "skill-editor.leave-full-screen",
            );
          },
        }}
        proposalNavigation={{
          proposalId,
          select: (id) => {
            detached(
              navigate({
                replace: true,
                search: ({ proposalId: _previous, ...search }) =>
                  id === undefined ? search : { ...search, proposalId: id },
              }),
              "skill-history.select-proposal",
            );
          },
        }}
        skillId={skillId}
      />
    </>
  );
}
