import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { SettledQueryViewFeedback } from "@/components/query-view-feedback";
import {
  SkillAccessList,
  SkillAccessPending,
} from "@/components/skill-access-list";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { localizeStarterSkill } from "@/lib/knowledge/built-in-skills";
import { librarySkillsOptions } from "@/lib/knowledge/library-queries";
import {
  type GrantCommand,
  skillAccessOptions,
  useManageSkillAccess,
} from "@/lib/knowledge/skill-access";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { queryView } from "@/lib/query-view.logic";
import { type SafeId, toSafeId } from "@/lib/safe-id";

const useSkillAccess = (
  subject:
    { type: "skill"; skillId: string } | { type: "group"; groupId: string },
) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const view = queryView(
    useQuery(skillAccessOptions({ organizationId, userId, ...subject })),
  );
  const mutation = useManageSkillAccess();
  const management =
    view.type === "items" &&
    view.items.canAdmin &&
    view.refetchError === undefined
      ? {
          pending: mutation.isPending,
          write: (command: GrantCommand, onSuccess?: () => void) =>
            mutation.mutate(command, { onSuccess: () => onSuccess?.() }),
        }
      : null;
  return { organizationId, userId, view, management };
};

export const SkillAccess = ({ skillId }: { skillId: string }) => {
  const t = useTranslations();
  const { organizationId, userId, view, management } = useSkillAccess({
    type: "skill",
    skillId,
  });
  const organization = queryView(useQuery(organizationOptions(organizationId)));
  const groups = queryView(
    useQuery(organizationGroupsOptions({ organizationId, userId })),
  );
  const id = toSafeId<"agentSkill">(skillId);
  return (
    <>
      <span className="text-muted-foreground pt-0.5 text-xs">
        {t("common.whoHasAccess")}
      </span>
      <div className="flex min-w-0 flex-col gap-2">
        <SettledQueryViewFeedback view={view} />
        <SettledQueryViewFeedback view={organization} />
        <SettledQueryViewFeedback view={groups} />
        {[view, organization, groups].some(
          ({ type }) => type === "pending",
        ) && <SkillAccessPending mode="skill" />}
        {view.type === "items" &&
          organization.type === "items" &&
          groups.type === "items" && (
            <SkillAccessList
              mode="skill"
              groups={groups.items.groups}
              grants={view.items.grants}
              management={
                groups.refetchError !== undefined ||
                organization.refetchError !== undefined
                  ? null
                  : management
              }
              options={[
                {
                  target: {
                    skillId: id,
                    granteeType: "organization",
                    granteeGroupId: null,
                    granteeUserId: null,
                  },
                  name: t("knowledge.skills.form.scopeTeam"),
                },
                ...groups.items.groups.map((group) => ({
                  target: {
                    skillId: id,
                    granteeType: "group" as const,
                    granteeGroupId: group.id,
                    granteeUserId: null,
                  },
                  name: group.name,
                  description: t("workspaces.overview.membersCount", {
                    count: group.userIds.length,
                  }),
                })),
                ...organization.items.members.map(
                  ({ userId: memberId, user }) => ({
                    target: {
                      skillId: id,
                      granteeType: "user" as const,
                      granteeGroupId: null,
                      granteeUserId: memberId,
                    },
                    name: user.name || user.email,
                    description: user.email,
                    image: user.image,
                  }),
                ),
              ]}
            />
          )}
      </div>
    </>
  );
};

export const GroupSkillAccess = ({
  groupId,
}: {
  groupId: SafeId<"organizationGroup">;
}) => {
  const t = useTranslations();
  const { organizationId, userId, view, management } = useSkillAccess({
    type: "group",
    groupId,
  });
  const skills = useInfiniteQuery(librarySkillsOptions(organizationId, userId));
  const directory = queryView(skills);
  const teamSkills =
    directory.type === "items"
      ? directory.items.pages.flatMap((page) =>
          page.items
            .filter((skill) => skill.scope === "team")
            .map((skill) => ({
              id: skill.id,
              slug: skill.slug,
              name:
                skill.origin === "default"
                  ? localizeStarterSkill(skill, t).name
                  : skill.name,
            })),
        )
      : [];
  const skillsByName = Map.groupBy(teamSkills, ({ name }) => name);
  const target = {
    granteeType: "group",
    granteeGroupId: groupId,
    granteeUserId: null,
  } as const;
  return (
    <div className="flex flex-col gap-2">
      <SettledQueryViewFeedback view={view} />
      <SettledQueryViewFeedback view={directory} />
      {(view.type === "pending" || directory.type === "pending") && (
        <SkillAccessPending mode="group" />
      )}
      {view.type === "items" && directory.type === "items" && (
        <SkillAccessList
          key={groupId}
          mode="group"
          grants={view.items.grants}
          management={directory.refetchError === undefined ? management : null}
          options={[
            {
              target: { ...target, skillId: null },
              name: t("knowledge.agentSkills.accessAll"),
            },
            ...teamSkills.map(({ id, slug, name }) => ({
              target: { ...target, skillId: id },
              name,
              // Only skills of the same name need their command to tell apart.
              description:
                (skillsByName.get(name)?.length ?? 0) > 1 ? slug : undefined,
            })),
          ]}
        />
      )}
      {skills.hasNextPage && (
        <Button
          className="self-start"
          variant="ghost"
          size="sm"
          loading={skills.isFetchingNextPage}
          onClick={() =>
            detached(skills.fetchNextPage(), "group-skill-access.load-more")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
    </div>
  );
};
