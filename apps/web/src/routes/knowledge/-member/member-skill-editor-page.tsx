import { useRef } from "react";

import { getRouteApi, useLocation, useRouter } from "@tanstack/react-router";

import { detached } from "@/lib/detached";
import { skillFileSearch } from "@/lib/knowledge/skill-file-address";
import { SkillEditor } from "@/routes/knowledge/-components/skill-editor";
import { SkillCitationCheckNotice } from "@/routes/knowledge/-member/skill-citation-check-notice";
import { SkillLawSuggestions } from "@/routes/knowledge/-member/skill-law-suggestions";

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
  const file = skillRoute.useSearch({ select: (search) => search.file });
  const looksAtDraft = skillRoute.useSearch({
    select: (search) => search.draft === true,
  });
  const fullScreen = skillRoute.useSearch({
    select: (search) => search.fullScreen === true,
  });
  const place = useLocation({ select: ({ state }) => state.__TSR_key });
  const navigate = skillRoute.useNavigate();
  const { history } = useRouter();
  // The page that full screen was entered from, while Back still leads to it.
  const enteredFrom = useRef<{
    index: number;
    proposalId: string | undefined;
  } | null>(null);
  return (
    <>
      <SkillCitationCheckNotice
        organizationId={organizationId}
        skillId={skillId}
      />
      <SkillLawSuggestions organizationId={organizationId} skillId={skillId} />
      <SkillEditor
        key={`${organizationId}:${skillId}`}
        draftView={{
          active: looksAtDraft,
          show: (shown) => {
            detached(
              navigate({
                replace: true,
                search: ({ draft: _shown, ...search }) =>
                  shown ? { ...search, draft: true } : search,
              }),
              "skill-editor.show-copy",
            );
          },
        }}
        fullScreen={{
          active: fullScreen,
          enter: () => {
            enteredFrom.current = {
              index: history.location.state.__TSR_index,
              proposalId,
            };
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
            if (
              from !== null &&
              from.index + 1 === history.location.state.__TSR_index &&
              from.proposalId === proposalId
            ) {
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
        fileNavigation={{
          path: file,
          place,
          select: (path, { replace }) => {
            detached(
              navigate({
                replace,
                search: (search) => skillFileSearch(search, path),
              }),
              "skill-editor.select-file",
            );
          },
        }}
        proposalNavigation={{
          proposalId,
          select: (id) => {
            detached(
              navigate({
                replace: true,
                // A proposal changes the instructions, so it opens over them.
                search: ({ file: _file, proposalId: _previous, ...search }) =>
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
