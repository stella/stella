import { getRouteApi } from "@tanstack/react-router";

import { KnowledgeMemberOnly } from "@/routes/knowledge/-knowledge-member-only";
import { MemberNewSkill } from "@/routes/knowledge/-member/member-new-skill";
import { NewSkillPending } from "@/routes/knowledge/-member/new-skill.pending";
import { ToolSkillShell } from "@/routes/knowledge/-member/tool-skill.pending";
import { ToolEntryNotFound } from "@/routes/knowledge/-tool-entry-not-found";

const newSkillRoute = getRouteApi("/knowledge/tools_/skills/new");

/** Where a member builds a skill with stella. */
export const NewSkillPage = () => {
  const thread = newSkillRoute.useSearch({ select: (s) => s.thread });
  return (
    <KnowledgeMemberOnly
      pending={<NewSkillPending />}
      visitor={{ kind: "page", page: <ToolEntryNotFound /> }}
    >
      {(organizationId) => (
        <ToolSkillShell>
          <MemberNewSkill
            // Each build has its own chat; a link to another one starts over.
            key={thread ?? "unassigned"}
            organizationId={organizationId}
            thread={thread}
          />
        </ToolSkillShell>
      )}
    </KnowledgeMemberOnly>
  );
};
