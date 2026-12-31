import { useRef, useState } from "react";
import type { RefObject } from "react";

import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import {
  MAX_ORGANIZATION_GROUP_NAME_LENGTH,
  ORGANIZATION_GROUP_ERROR,
} from "@stll/api-contract/organization-groups";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import { Form } from "@stll/ui/form";
import { PlusIcon } from "@stll/ui/icons";
import { getInitials } from "@stll/ui/initials";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  List,
  ListGroup,
  ListGroupAction,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItemMedia,
} from "@stll/ui/list";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { SettingsPanel, SettingsRow } from "@stll/ui/settings";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { GroupSkillAccess } from "@/components/skill-access";
import { UserIdentity } from "@/components/user-avatar";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";
import { APIError } from "@/lib/errors/api";
import { describeUserError } from "@/lib/errors/user-toast";
import type { useManageOrganizationGroups } from "@/lib/organization/groups";
import type { OrganizationGroup } from "@/lib/organization/queries";

type Management = Pick<
  ReturnType<typeof useManageOrganizationGroups>,
  "mutate" | "mutateAsync" | "isPending"
>;
type Member = {
  userId: string;
  user: { name: string; email: string; image?: string | null | undefined };
};

const GroupNameForm = ({
  group,
  management,
  close,
}: {
  group: OrganizationGroup | null;
  management: Management;
  close: () => void;
}) => {
  const t = useTranslations();
  const [name, setName] = useState(group?.name ?? "");
  const [takenName, setTakenName] = useState<string | null>(null);
  const once = useSingleFlight();
  const trimmed = name.trim();
  return (
    <SettingsPanel>
      <Form
        layout="inline"
        density="compact"
        onSubmit={(event) => {
          event.preventDefault();
          if (!trimmed || management.isPending) {
            return;
          }
          detached(
            once.runSettled((onSettled) => {
              management.mutate(
                group === null
                  ? { type: "create", name: trimmed }
                  : { type: "rename", groupId: group.id, name: trimmed },
                {
                  onSuccess: close,
                  onSettled,
                  onError: (error) => {
                    if (
                      APIError.is(error) &&
                      error.code === ORGANIZATION_GROUP_ERROR.nameTaken
                    ) {
                      setTakenName(trimmed);
                    }
                  },
                },
              );
            }),
            "knowhow-groups.save",
          );
        }}
      >
        <div className="min-w-40 flex-1">
          <Input
            aria-label={t("inspector.groups.name")}
            aria-invalid={takenName === trimmed}
            autoFocus
            disabled={once.pending}
            maxLength={MAX_ORGANIZATION_GROUP_NAME_LENGTH}
            onChange={(event) => setName(event.currentTarget.value)}
            placeholder={t("inspector.groups.name")}
            value={name}
          />
          {takenName === trimmed && (
            <p className="text-destructive text-sm" role="alert">
              {t("settings.organization.knowhowGroupNameTaken")}
            </p>
          )}
        </div>
        <Button
          size="sm"
          type="button"
          variant="ghost"
          onClick={close}
          disabled={once.pending}
          disabledReason={t("common.saving")}
        >
          {t("common.cancel")}
        </Button>
        <Button
          size="sm"
          type="submit"
          loading={once.pending}
          disabled={!trimmed || management.isPending}
          disabledReason={!trimmed ? t("common.enterName") : t("common.saving")}
        >
          {t("common.save")}
        </Button>
      </Form>
    </SettingsPanel>
  );
};

const GroupMembers = ({
  group,
  rosterReady,
  members,
  management,
}: {
  group: OrganizationGroup;
  rosterReady: boolean;
  members: readonly Member[];
  management: Management;
}) => {
  const t = useTranslations();
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const included = new Set(group.userIds);
  const matches = filterBySearchQuery({
    items: members,
    query,
    fields: ({ user }) => [user.name, user.email],
  });
  return (
    <div className="flex flex-col gap-2">
      <SearchField
        ref={field}
        aria-label={t("common.searchMembers")}
        placeholder={t("common.searchMembers")}
        clearLabel={t("common.clearSearch")}
        value={query}
        onValueChange={setQuery}
        size="sm"
      />
      <ScrollArea
        axis="vertical"
        className="max-h-64"
        aria-busy={management.isPending}
      >
        {matches.map(({ userId, user }) => (
          <div className="flex items-center gap-2 py-1" key={userId}>
            <Checkbox
              id={`group-member-${userId}`}
              checked={included.has(userId)}
              disabled={management.isPending || !rosterReady}
              onCheckedChange={(checked) =>
                management.mutate({
                  type: checked ? "addMember" : "removeMember",
                  groupId: group.id,
                  userId,
                })
              }
            />
            <Label htmlFor={`group-member-${userId}`} variant="choice">
              <UserIdentity
                as="span"
                name={user.name}
                image={user.image}
                secondaryText={user.email}
              />
            </Label>
          </div>
        ))}
        {matches.length === 0 && (
          <CollectionEmpty
            layout="inline"
            filters={null}
            elsewhere={null}
            search={{
              query: toSearchQuery(query),
              onClear: () => setQuery(""),
              field,
            }}
            noRecords={t("organization.members.noMembersFound")}
          />
        )}
      </ScrollArea>
    </div>
  );
};

type Editor =
  | { type: "create" }
  | { type: "rename" | "delete" | "members" | "skills"; groupId: string };

export const KnowhowGroups = ({
  groups,
  rosterReady,
  members,
  management,
  onClearSearch,
  searchField,
  query,
}: {
  groups: readonly OrganizationGroup[];
  rosterReady: boolean;
  members: readonly Member[];
  management: Management | null;
  query: string;
  searchField: RefObject<HTMLInputElement | null>;
  onClearSearch: () => void;
}) => {
  const t = useTranslations();
  const [editor, setEditor] = useState<Editor | null>(null);
  const close = () => setEditor(null);
  const matches = filterBySearchQuery({
    items: groups,
    query,
    fields: (group) => [group.name],
  });
  if (groups.length === 0 && management === null) {
    return null;
  }
  const title = t("settings.organization.knowhowGroups");
  const action = management !== null && editor?.type !== "create" && (
    <ListGroupAction className="me-1">
      <Button
        variant="ghost"
        size="xs"
        onClick={() => setEditor({ type: "create" })}
        disabled={management.isPending}
        disabledReason={t("common.saving")}
      >
        <PlusIcon aria-hidden="true" />
        {t("inspector.groups.newGroup")}
      </Button>
    </ListGroupAction>
  );
  return (
    <ListGroup aria-labelledby="knowhow-groups-title">
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle id="knowhow-groups-title">{title}</ListGroupTitle>
        </ListGroupHeading>
        {action}
      </ListGroupHeader>
      {(groups.length > 0 || editor?.type === "create") && (
        <List>
          {management && editor?.type === "create" && (
            <GroupNameForm group={null} management={management} close={close} />
          )}
          {matches.length === 0 && editor?.type !== "create" && (
            <SettingsPanel>
              <CollectionEmpty
                layout="inline"
                filters={null}
                elsewhere={null}
                search={{
                  query: toSearchQuery(query),
                  onClear: onClearSearch,
                  field: searchField,
                }}
                noRecords={t("settings.organization.knowhowGroupsEmpty")}
              />
            </SettingsPanel>
          )}
          {matches.map((group) => {
            const { id, name } = group;
            if (
              management &&
              editor?.type === "rename" &&
              editor.groupId === id
            ) {
              return (
                <GroupNameForm
                  key={id}
                  group={group}
                  management={management}
                  close={close}
                />
              );
            }
            const expanded =
              editor?.type === "members" && editor.groupId === id;
            const showSkills =
              editor?.type === "skills" && editor.groupId === id;
            const toggleSkills = () =>
              setEditor(showSkills ? null : { type: "skills", groupId: id });
            const toggle = () =>
              setEditor(expanded ? null : { type: "members", groupId: id });
            return (
              <EntityActions
                key={id}
                label={t("common.actions")}
                heading={name}
                actions={
                  management
                    ? [
                        {
                          label: t("catalogue.filter.skills"),
                          onClick: toggleSkills,
                          disabled: management.isPending,
                        },
                        {
                          label: t("common.members"),
                          onClick: toggle,
                          disabled: management.isPending,
                        },
                        {
                          label: t("common.rename"),
                          onClick: () =>
                            setEditor({ type: "rename", groupId: id }),
                          disabled: management.isPending,
                        },
                        {
                          label: t("common.delete"),
                          onClick: () =>
                            setEditor({ type: "delete", groupId: id }),
                          variant: "destructive",
                          disabled: management.isPending,
                        },
                      ]
                    : []
                }
              >
                <SettingsRow
                  media={
                    <ListItemMedia variant="initial">
                      {getInitials(name)}
                    </ListItemMedia>
                  }
                  title={name}
                  description={t("workspaces.overview.membersCount", {
                    count: group.userIds.length,
                  })}
                  footer={
                    management && showSkills ? (
                      <GroupSkillAccess groupId={group.id} />
                    ) : (
                      management &&
                      expanded && (
                        <GroupMembers
                          group={group}
                          rosterReady={rosterReady}
                          members={members}
                          management={management}
                        />
                      )
                    )
                  }
                >
                  {management && (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-expanded={showSkills}
                        selected={showSkills}
                        aria-pressed={showSkills}
                        onClick={toggleSkills}
                        disabled={management.isPending}
                        disabledReason={t("common.saving")}
                      >
                        {t("catalogue.filter.skills")}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        aria-expanded={expanded}
                        selected={expanded}
                        aria-pressed={expanded}
                        onClick={toggle}
                        disabled={management.isPending}
                        disabledReason={t("common.saving")}
                      >
                        {t("common.members")}
                      </Button>
                      <EntityActionsButton />
                      {editor?.type === "delete" && editor.groupId === id && (
                        <DestructiveConfirmDialog
                          open
                          onOpenChange={(open) => {
                            if (!open) {
                              close();
                            }
                          }}
                          phrase="in-title"
                          title={t(
                            "settings.organization.knowhowGroupDeleteTitle",
                            { name: isolatedText(name) },
                          )}
                          description={t("common.cannotBeUndone")}
                          cancelLabel={t("common.cancel")}
                          confirmLabel={t("common.delete")}
                          confirmation={name}
                          describeFailure={(error) =>
                            describeUserError(error, t("errors.actionFailed"))
                          }
                          inputLabel={t("common.typeNameToConfirm")}
                          loading={management.isPending}
                          onConfirm={async () => {
                            await management.mutateAsync({
                              type: "delete",
                              groupId: id,
                            });
                            return "done";
                          }}
                        />
                      )}
                    </>
                  )}
                </SettingsRow>
              </EntityActions>
            );
          })}
        </List>
      )}
    </ListGroup>
  );
};
