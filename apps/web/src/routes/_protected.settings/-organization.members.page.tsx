import { useRef, useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi, useSearch } from "@tanstack/react-router";
import { useNow, useTranslations } from "use-intl";

import { directedLine, isolatedText } from "@stll/api-contract/display-name";
import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { compareByLocale } from "@stll/collation";
import { assignableRoles } from "@stll/permissions";
import { Button } from "@stll/ui/button";
import { Collapsible, CollapsiblePanel } from "@stll/ui/collapsible";
import { ContextMenuActionItems } from "@stll/ui/context-menu";
import {
  DestructiveConfirm,
  DestructiveConfirmDialog,
} from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { EntityActions } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import {
  ArrowDownIcon,
  ArrowUpDownIcon,
  ArrowUpIcon,
  ChevronRightIcon,
} from "@stll/ui/icons";
import { ListItem, ListItemTitle } from "@stll/ui/list";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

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
import { roleTranslationKeys } from "@/lib/organization/consts";
import { useManageOrganizationGroups } from "@/lib/organization/groups";
import { memberNameToType } from "@/lib/organization/member-name.logic";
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
import {
  AiClientPolicyPlaceholder,
  AiClientPolicySection,
} from "@/routes/_protected.settings/organization/-components/organization/ai-client-policy-section";
import { KnowhowGroups } from "@/routes/_protected.settings/organization/-components/organization/knowhow-groups";
import { OrganizationListToolbar } from "@/routes/_protected.settings/organization/-components/organization/list-toolbar";
import { MemberAiClientAccessCell } from "@/routes/_protected.settings/organization/-components/organization/member-ai-client-access-cell";
import { MemberBillingAccessCell } from "@/routes/_protected.settings/organization/-components/organization/member-billing-access-cell";
import { RoleCell } from "@/routes/_protected.settings/organization/-components/organization/member-role-cell";
import { filterOrganizationLists } from "@/routes/_protected.settings/organization/-components/organization/members-search.logic";
import { ResetMemberTwoFactorDialog } from "@/routes/_protected.settings/organization/-components/two-factor/reset-member-two-factor-dialog";

import { SettingsFoldTrigger } from "./-components/settings-fold";
import {
  INITIAL_MEMBERS_SORT,
  MembersShell,
} from "./-organization.members.pending";
import type { Sort, SortKey } from "./-organization.members.pending";

const routeApi = getRouteApi("/_protected/settings/organization/members");

/** /settings/organization/members: the organization's members and invitations. */
export const MembersPage = () => {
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
  const billingHelp = t("organization.members.billingAccessDescription");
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
  const aiAccessLabel =
    aiClientSettings?.mode === "all_members"
      ? t("settings.organization.aiClientsKeepAccess")
      : t("settings.organization.aiClientsCanConnect");
  const aiClientPolicy = (() => {
    if (!managesAiClients) {
      return null;
    }
    if (aiClientView.type === "pending") {
      return <AiClientPolicyPlaceholder />;
    }
    if (aiClientSettings === undefined) {
      return <QueryViewFeedback view={aiClientView} />;
    }
    return <AiClientPolicySection settings={aiClientSettings} />;
  })();

  return (
    <MembersShell
      aiClientPolicy={aiClientPolicy}
      count={t("workspaces.overview.membersCount", {
        count: filteredMembers.length,
      })}
      sort={<MemberSort sort={sort} toggleSort={toggleSort} />}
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
      toolbar={<OrganizationListToolbar searchField={searchField} />}
    >
      {filteredMembers.map((member) => {
        const aiRowId = `member-ai-${member.id}`;
        const disconnects =
          aiClientSettings?.mode === "allowed_members" &&
          allowedAiMemberIds?.has(member.id) === true &&
          !hasOrganizationManagementAccess(member.role);
        const isSelf = member.userId === userId;
        const access =
          isSelf || !manageableRoles.includes(member.role)
            ? "view"
            : managementAccess;
        return (
          <MemberActions
            key={`${member.id}:${access}`}
            access={access}
            member={member}
            mutation={removeMember}
          >
            {(aiAccess, actions) => (
              <Collapsible>
                <SettingsFoldTrigger
                  label={member.user.name}
                  status={t(roleTranslationKeys[member.role].labelKey)}
                >
                  <UserIdentity
                    as="span"
                    avatarClassName="size-8 shrink-0 text-3xs"
                    image={member.user.image}
                    name={member.user.name}
                    secondaryText={member.user.email}
                    nameClassName="group-data-panel-open/fold:wrap-anywhere group-data-panel-open/fold:whitespace-normal"
                    secondaryClassName="font-normal group-data-panel-open/fold:wrap-anywhere group-data-panel-open/fold:whitespace-normal"
                  />
                </SettingsFoldTrigger>
                <CollapsiblePanel>
                  <ul className="divide-border-subtle divide-y">
                    <SettingsRow
                      control="value"
                      title={t("common.role")}
                      description={
                        <Tooltip
                          content={formatFullTimestamp(member.createdAt)}
                          render={<span />}
                        >
                          {t("organization.members.joined")}{" "}
                          {formatter.dateTime(
                            new Date(member.createdAt),
                            MEDIUM_DATE_FORMAT,
                          )}
                        </Tooltip>
                      }
                    >
                      <RoleCell
                        key={member.role}
                        currentUserRole={currentUserRole}
                        isSelf={isSelf}
                        memberEmail={member.user.email}
                        memberId={member.id}
                        memberName={member.user.name}
                        memberRole={member.role}
                      />
                    </SettingsRow>
                    {timeBilling && (
                      <SettingsRow
                        control="value"
                        title={
                          <DottedDetail
                            title={t("organization.members.billingAccess")}
                            detail={billingHelp}
                          >
                            {t("organization.members.billingAccess")}
                          </DottedDetail>
                        }
                      >
                        <MemberBillingAccessCell
                          memberId={member.id}
                          role={member.role}
                          billingAccess={member.billingAccess}
                          timeBilling={timeBilling}
                        />
                      </SettingsRow>
                    )}
                    {allowedAiMemberIds !== undefined && (
                      <SettingsRow
                        control="value"
                        id={aiRowId}
                        title={aiAccessLabel}
                        description={
                          disconnects
                            ? t(
                                "settings.organization.aiClientsDisconnectNotice",
                              )
                            : undefined
                        }
                      >
                        <MemberAiClientAccessCell
                          memberId={member.id}
                          rowId={aiRowId}
                          label={`${aiAccessLabel} ${member.user.name}`}
                          disconnects={disconnects}
                          mutation={aiAccess}
                          role={member.role}
                          allowedMemberIds={allowedAiMemberIds}
                        />
                      </SettingsRow>
                    )}
                    {actions.length > 0 && <MemberMenu actions={actions} />}
                  </ul>
                </CollapsiblePanel>
              </Collapsible>
            )}
          </MemberActions>
        );
      })}
      {filteredMembers.length === 0 && (
        <SettingsPanel>
          <p className="text-muted-foreground text-center text-sm">
            {t("organization.members.noMembersFound")}
          </p>
        </SettingsPanel>
      )}
    </MembersShell>
  );
};

const MemberSort = ({
  sort,
  toggleSort,
}: {
  sort: Sort;
  toggleSort: (key: SortKey) => void;
}) => {
  const t = useTranslations();
  const ascending = sort.dir === "asc";
  const directions = {
    name: ascending
      ? t("workspaces.properties.sortAscendingText")
      : t("workspaces.properties.sortDescendingText"),
    role: ascending
      ? t("organization.roles.owner")
      : t("organization.roles.external"),
    joined: ascending
      ? t("workspaces.properties.sortAscendingDate")
      : t("workspaces.properties.sortDescendingDate"),
  };
  const Direction = sort.dir === "asc" ? ArrowUpIcon : ArrowDownIcon;
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            aria-label={t("common.sort")}
            tooltip={t("common.sort")}
            variant="muted"
            size="icon-sm"
          />
        }
      >
        <ArrowUpDownIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {(
          [
            ["name", t("common.user")],
            ["role", t("common.role")],
            ["joined", t("organization.members.joined")],
          ] as const
        ).map(([key, label]) => (
          <MenuItem key={key} onClick={() => toggleSort(key)}>
            <span className="flex-1">{label}</span>
            {sort.key === key && (
              <>
                <span className="sr-only">{directions[key]}</span>
                <Direction />
              </>
            )}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
};

type MemberActionsProps = {
  member: { id: string; user: { name: string; email: string } };
  mutation: ReturnType<typeof useRemoveMember>;
  access: "view" | "manage" | "manage-and-reset";
  children: (
    aiAccess: ReturnType<typeof useUpdateMemberAiClientAccess>,
    actions: EntityAction[],
  ) => React.ReactNode;
};

const MemberActions = ({
  member: {
    id,
    user: { email, name },
  },
  mutation,
  access,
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
  const nameToType = memberNameToType(name);
  const question = {
    cancelLabel: t("common.cancel"),
    confirmLabel: t("common.removeMember"),
    describeFailure: (error: unknown) =>
      describeUserError(error, t("errors.actionFailed")),
    onConfirm: handleConfirm,
    onOpenChange: handleOpenChange,
    open: true,
  };
  const aiAccess = useUpdateMemberAiClientAccess(id);
  const actions: EntityAction[] = [];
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
      <SettingsPanel inset="flush">
        <EntityActions actions={actions} label={t("common.actions")}>
          {children(aiAccess, actions)}
        </EntityActions>
      </SettingsPanel>
      {dialog === "reset" && (
        <ResetMemberTwoFactorDialog
          memberId={id}
          memberName={name}
          onOpenChange={handleOpenChange}
          open
        />
      )}
      {dialog === "remove" &&
        (nameToType === null ? (
          <DestructiveConfirm
            {...question}
            title={t("organization.members.removeTitle", {
              member: directedLine(email, "ltr"),
            })}
          />
        ) : (
          <DestructiveConfirmDialog
            {...question}
            confirmation={nameToType}
            // Two members can have the same name.
            description={<bdi dir="ltr">{email}</bdi>}
            inputLabel={t("organization.members.typeNameToConfirm")}
            phrase="in-title"
            title={t("organization.members.removeTitle", {
              member: isolatedText(nameToType),
            })}
          />
        ))}
    </>
  );
};

const MemberMenu = ({ actions }: { actions: EntityAction[] }) => {
  const t = useTranslations();
  return (
    <Menu>
      <ListItem render={<MenuTrigger />}>
        <ListItemTitle className="flex-1">
          {t("organization.members.moreActions")}
        </ListItemTitle>
        <DirectionalIcon
          icon={ChevronRightIcon}
          aria-hidden="true"
          className="text-muted-foreground size-4"
        />
      </ListItem>
      <MenuPopup align="end">
        <ContextMenuActionItems actions={actions} />
      </MenuPopup>
    </Menu>
  );
};
