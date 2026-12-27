import { useRef, useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useSearch } from "@tanstack/react-router";
import { useNow, useTranslations } from "use-intl";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { compareByLocale } from "@stll/collation";
import { assignableRoles } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { CircleHelpIcon } from "@stll/ui/icons";
import { SortableHead, TableCell, TableRow } from "@stll/ui/table";
import { stellaToast } from "@stll/ui/toast";
import { useIsMobile } from "@stll/ui/use-mobile";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { UserIdentity } from "@/components/user-avatar";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import { roleOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import { describeUserError } from "@/lib/errors/user-toast";
import {
  organizationAiClientAccessOptions,
  useUpdateMemberAiClientAccess,
} from "@/lib/organization/ai-client-access";
import { useManageOrganizationGroups } from "@/lib/organization/groups";
import {
  useCancelInvitation,
  useInviteMember,
  useRemoveMember,
} from "@/lib/organization/mutations";
import {
  organizationGroupsOptions,
  organizationOptions,
} from "@/lib/organization/queries";
import { hasOrganizationManagementAccess } from "@/lib/organization/role-assignment.logic";
import { queryView } from "@/lib/query-view.logic";
import { formatFullTimestamp, MEDIUM_DATE_FORMAT } from "@/lib/relative-time";
import { MembersInvitations } from "@/routes/_protected.settings/organization/-components/members-invitations";
import { AiClientPolicySection } from "@/routes/_protected.settings/organization/-components/organization/ai-client-policy-section";
import { KnowhowGroups } from "@/routes/_protected.settings/organization/-components/organization/knowhow-groups";
import { OrganizationListToolbar } from "@/routes/_protected.settings/organization/-components/organization/list-toolbar";
import { MemberAiClientAccessCell } from "@/routes/_protected.settings/organization/-components/organization/member-ai-client-access-cell";
import { MemberBillingAccessCell } from "@/routes/_protected.settings/organization/-components/organization/member-billing-access-cell";
import { RoleCell } from "@/routes/_protected.settings/organization/-components/organization/member-role-cell";
import { filterOrganizationLists } from "@/routes/_protected.settings/organization/-components/organization/members-search.logic";
import { ResetMemberTwoFactorDialog } from "@/routes/_protected.settings/organization/-components/two-factor/reset-member-two-factor-dialog";

import {
  INITIAL_MEMBERS_SORT,
  MEMBER_COLUMN_COUNT,
  MemberRowCells,
  MembersShell,
} from "./-organization.members.pending";
import type { Sort, SortKey } from "./-organization.members.pending";

const routeApi = getRouteApi("/_protected/settings/organization/members");

/** /settings/organization/members: the organization's members and invitations. */
export const MembersPage = () => {
  const compact = useIsMobile();
  // Re-read the clock so an invitation that expires while the page stays
  // open moves from Pending to Past invitations.
  const now = useNow({ updateInterval: 60_000 });
  const t = useTranslations();
  const formatter = useFormatter();
  const locale = useFormattingLocale();
  const activeOrganizationId = routeApi.useRouteContext({
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  const { data } = useSuspenseQuery(organizationOptions(activeOrganizationId));
  const { data: currentUserRole } = useSuspenseQuery(roleOptions);
  const userId = routeApi.useRouteContext({
    select: (ctx) => ctx.user.id,
  });
  const groupQuery = useQuery(
    organizationGroupsOptions({
      organizationId: activeOrganizationId,
      userId,
    }),
  );
  const groupView = queryView(groupQuery);
  const canManageGroups = usePermissions({ organizationGroup: ["update"] });
  const manageGroups = useManageOrganizationGroups();
  const searchField = useRef<HTMLInputElement>(null);
  const navigate = routeApi.useNavigate();
  const q = useSearch({
    from: "/_protected/settings/organization",
    select: (s) => s.q,
  });

  const [sort, setSort] = useState<Sort>(INITIAL_MEMBERS_SORT);

  const toggleSort = (key: SortKey) => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: "asc" },
    );
  };

  const { invitations: filteredInvitations, members } = filterOrganizationLists(
    {
      invitations: data.invitations,
      members: data.members,
      query: q,
    },
  );
  const filteredMembers = (() => {
    const compareName = compareByLocale(locale);
    const sorted = members.toSorted((a, b) => {
      let cmp: number;
      if (sort.key === "name") {
        cmp = compareName(a.user.name, b.user.name);
      } else if (sort.key === "role") {
        cmp =
          ORGANIZATION_ROLE_NAMES.indexOf(a.role) -
          ORGANIZATION_ROLE_NAMES.indexOf(b.role);
      } else {
        cmp = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
      }
      return sort.dir === "asc" ? cmp : -cmp;
    });

    return sorted;
  })();

  const manageableRoles = assignableRoles(currentUserRole);
  const removeMember = useRemoveMember();
  const managementAccess = usePermissions({ member: ["update"] })
    ? "manage-and-reset"
    : "manage";
  const cancelInvitation = useCancelInvitation();
  const timeBilling = useTimeBillingPreviewEnabled();
  const inviteMember = useInviteMember();
  // Only owners and admins may read who may connect AI assistants.
  const managesAiClients = hasOrganizationManagementAccess(currentUserRole);
  const aiClientView = queryView(
    useQuery({
      ...organizationAiClientAccessOptions({
        organizationId: activeOrganizationId,
        userId,
      }),
      enabled: managesAiClients,
    }),
  );
  const aiClientSettings =
    managesAiClients && aiClientView.type === "items"
      ? aiClientView.items
      : undefined;
  const allowedAiMemberIds =
    aiClientSettings === undefined
      ? undefined
      : new Set(aiClientSettings.allowedMemberIds);
  const aiClientPolicy = (() => {
    if (!managesAiClients) {
      return null;
    }
    if (aiClientSettings === undefined) {
      return <QueryViewFeedback view={aiClientView} />;
    }
    return (
      <AiClientPolicySection compact={compact} settings={aiClientSettings} />
    );
  })();

  return (
    <MembersShell
      aiClientPolicy={aiClientPolicy}
      billingHeaderHelp={
        <Tooltip
          content={
            <span className="block max-w-64 text-wrap">
              {t("organization.members.billingAccessDescription")}
            </span>
          }
          render={
            <Button
              aria-label={t("organization.members.billingAccess")}
              size="icon-xs"
              variant="muted"
            />
          }
        >
          <CircleHelpIcon aria-hidden="true" className="size-3.5" />
        </Tooltip>
      }
      groups={
        <>
          <QueryViewFeedback view={groupView} />
          {groupView.type === "items" && (
            <KnowhowGroups
              key={activeOrganizationId}
              groups={groupView.items.groups}
              rosterReady={
                groupQuery.fetchStatus === "idle" &&
                groupView.refetchError === undefined
              }
              members={data.members}
              searchField={searchField}
              query={q ?? ""}
              onClearSearch={() =>
                detached(
                  navigate({
                    to: "/settings/organization/members",
                    search: (prev) => ({ ...prev, q: undefined }),
                  }),
                  "knowhow-groups.clear-search",
                )
              }
              management={canManageGroups ? manageGroups : null}
            />
          )}
        </>
      }
      invitations={
        <MembersInvitations
          manageableRoles={manageableRoles}
          invitations={filteredInvitations}
          now={now}
          resendPending={inviteMember.isPending}
          cancelPending={cancelInvitation.isPending}
          onCancel={(invitationId) => cancelInvitation.mutate(invitationId)}
          onResend={(invitation) =>
            inviteMember.mutate(
              { email: invitation.email, role: invitation.role, resend: true },
              {
                onSuccess: () => {
                  stellaToast.add({
                    title: t("success.invitationResent"),
                    type: "success",
                  });
                },
              },
            )
          }
        />
      }
      renderSortableHead={({ className, label, sortKey }) => (
        <SortableHead
          className={className}
          key={sortKey}
          onSort={() => toggleSort(sortKey)}
          sortDirection={sort.key === sortKey ? sort.dir : null}
        >
          {label}
        </SortableHead>
      )}
      toolbar={<OrganizationListToolbar searchField={searchField} />}
    >
      {filteredMembers.map((member) => {
        const isSelf = member.userId === userId;
        const access =
          isSelf || !manageableRoles.includes(member.role)
            ? "view"
            : managementAccess;
        return (
          <MemberActions
            key={`${member.id}:${access}`}
            access={access}
            aiClientAllowed={
              compact && !hasOrganizationManagementAccess(member.role)
                ? allowedAiMemberIds?.has(member.id)
                : undefined
            }
            member={member}
            mutation={removeMember}
          >
            {(aiAccess) => (
              <MemberRowCells
                cells={{
                  user: (
                    <UserIdentity
                      avatarClassName="size-8 shrink-0 text-3xs"
                      image={member.user.image}
                      name={member.user.name}
                      secondaryText={member.user.email}
                    />
                  ),
                  role: (
                    <RoleCell
                      key={member.role}
                      currentUserRole={currentUserRole}
                      isSelf={isSelf}
                      memberEmail={member.user.email}
                      memberId={member.id}
                      memberRole={member.role}
                    />
                  ),
                  billing: (
                    <MemberBillingAccessCell
                      memberId={member.id}
                      role={member.role}
                      billingAccess={member.billingAccess}
                      timeBilling={timeBilling}
                    />
                  ),
                  aiClients: compact ? null : (
                    <MemberAiClientAccessCell
                      memberId={member.id}
                      memberName={member.user.name}
                      mutation={aiAccess}
                      role={member.role}
                      allowedMemberIds={allowedAiMemberIds}
                    />
                  ),
                  joined: (
                    <Tooltip
                      content={formatFullTimestamp(member.createdAt)}
                      render={<span />}
                    >
                      {formatter.dateTime(
                        new Date(member.createdAt),
                        MEDIUM_DATE_FORMAT,
                      )}
                    </Tooltip>
                  ),
                  actions: <EntityActionsButton />,
                }}
              />
            )}
          </MemberActions>
        );
      })}
      {filteredMembers.length === 0 && (
        <TableRow>
          <TableCell align="center" colSpan={MEMBER_COLUMN_COUNT} tone="muted">
            {t("organization.members.noMembersFound")}
          </TableCell>
        </TableRow>
      )}
    </MembersShell>
  );
};

type MemberActionsProps = {
  aiClientAllowed: boolean | undefined;
  member: { id: string; user: { name: string; email: string } };
  mutation: ReturnType<typeof useRemoveMember>;
  access: "view" | "manage" | "manage-and-reset";
  children: (
    aiAccess: ReturnType<typeof useUpdateMemberAiClientAccess>,
  ) => React.ReactNode;
};

const MemberActions = ({
  member: {
    id,
    user: { email, name },
  },
  mutation,
  access,
  aiClientAllowed,
  children,
}: MemberActionsProps) => {
  const t = useTranslations();
  const [dialog, setDialog] = useState<"remove" | "reset" | null>(null);
  const handleConfirm = async (): Promise<DestructiveConfirmOutcome> => {
    await mutation.mutateAsync(id);
    return "done";
  };
  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setDialog(null);
    }
  };
  const aiAccess = useUpdateMemberAiClientAccess(id);
  const actions: EntityAction[] = [];
  if (aiClientAllowed !== undefined) {
    actions.push({
      label: t("settings.organization.aiClientsCanConnect"),
      checked: aiClientAllowed,
      disabled: aiAccess.isPending,
      onClick: () => aiAccess.mutate(!aiClientAllowed),
    });
  }
  if (access === "manage-and-reset") {
    actions.push({
      label: t("settings.organization.twoFactor.resetAction"),
      onClick: () => setDialog("reset"),
    });
  }
  if (access !== "view") {
    actions.push({
      label: t("common.removeMember"),
      variant: "destructive",
      disabled: mutation.isPending,
      onClick: () => setDialog("remove"),
    });
  }
  return (
    <>
      <EntityActions
        actions={actions}
        label={t("common.actions")}
        render={<TableRow className="group" />}
      >
        {children(aiAccess)}
      </EntityActions>
      {dialog === "reset" && (
        <ResetMemberTwoFactorDialog
          memberId={id}
          memberName={name}
          onOpenChange={handleOpenChange}
          open
        />
      )}
      {dialog === "remove" && (
        <DestructiveConfirmDialog
          cancelLabel={t("common.cancel")}
          confirmation={email}
          confirmLabel={t("common.removeMember")}
          description={name}
          describeFailure={(error) =>
            describeUserError(error, t("errors.actionFailed"))
          }
          inputLabel={t("organization.members.typeEmailToConfirm", { email })}
          loading={mutation.isPending}
          onConfirm={handleConfirm}
          onOpenChange={handleOpenChange}
          open
          title={t("common.removeMember")}
        />
      )}
    </>
  );
};
