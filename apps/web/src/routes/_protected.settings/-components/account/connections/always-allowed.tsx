import type { ReactElement } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { GlobeIcon, LockIcon, PencilIcon, PlugIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { ItemRow } from "@stll/ui/rows";
import { SettingsSection } from "@stll/ui/settings";
import { cn } from "@stll/ui/utils";

import { CHAT_LOCAL_HARNESS_NAMES } from "@/components/chat/chat-run-target-menu.logic";
import {
  getChatToolIcon,
  getChatToolTitleKey,
} from "@/components/chat/chat-ui-tools";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import {
  agentPermissionsOptions,
  removeStandingPermission,
  type StandingPermission,
} from "@/features/chat/chat-agent-permissions";
import {
  removeStandingToolGrant,
  type StandingToolGrant,
  standingToolGrantsOptions,
} from "@/features/chat/chat-tool-grants";
import { useMessageLocale } from "@/i18n/message-locale";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { type QueryView, queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

type PermissionItemProps = {
  icon: typeof GlobeIcon;
  title: string;
  /** Who acts on the permission; a connected service is its own title. */
  actor: string | undefined;
  /** Names the permission for a screen reader. */
  name: string;
  remove: { isError: boolean; isPending: boolean };
  onRemove: () => void;
};

const PermissionItem = ({
  icon,
  title,
  actor,
  name,
  remove,
  onRemove,
}: PermissionItemProps) => {
  const t = useTranslations();
  const direction = getUiLocaleDirection(useMessageLocale());
  return (
    <ItemRow
      media={{ type: "icon", icon }}
      title={title}
      description={
        actor !== undefined && direction === "rtl" ? `\u200F${actor}` : actor
      }
      state={
        remove.isError
          ? {
              type: "error",
              message: t("settings.connections.permissions.removeFailed"),
            }
          : undefined
      }
      actions={[
        {
          kind: "button",
          label: t("common.remove"),
          ariaLabel: t("settings.connections.permissions.remove", { name }),
          onPress: onRemove,
          pending: remove.isPending,
        },
      ]}
    />
  );
};

const actionKey = (permission: StandingPermission) =>
  permission.harness === "codex"
    ? "settings.connections.permissions.open"
    : "settings.connections.permissions.search";

/** What a program on the user's computer may do. */
const PermissionRow = ({ permission }: { permission: StandingPermission }) => {
  const t = useTranslations();
  const remove = useResourceMutation({
    resource: {
      mutation: "removeStandingPermission",
      scope: { type: "organization" },
    },
    mutationFn: removeStandingPermission,
    retry: false,
  });
  const program = CHAT_LOCAL_HARNESS_NAMES[permission.harness];
  return (
    <PermissionItem
      icon={GlobeIcon}
      title={t(actionKey(permission))}
      actor={program}
      name={program}
      remove={remove}
      onRemove={() => remove.mutate(permission.id)}
    />
  );
};

const STELLA = "stella";

/** The step or the connected service a grant covers, as people read it. */
const useGrantTitle = () => {
  const t = useTranslations();
  return (grant: StandingToolGrant) =>
    grant.mcpConnectorName ?? t(getChatToolTitleKey(grant.toolName ?? ""));
};

/** What stella's own AI may do: one of its steps, or a connected service. */
const GrantRow = ({ grant }: { grant: StandingToolGrant }) => {
  const title = useGrantTitle()(grant);
  const remove = useResourceMutation({
    resource: {
      mutation: "removeStandingToolGrant",
      scope: { type: "organization" },
    },
    mutationFn: removeStandingToolGrant,
    retry: false,
  });
  return (
    <PermissionItem
      icon={grantIcon(grant)}
      title={title}
      actor={grant.toolName === null ? undefined : STELLA}
      name={title}
      remove={remove}
      onRemove={() => remove.mutate(grant.id)}
    />
  );
};

const grantIcon = ({ toolName }: StandingToolGrant) => {
  if (toolName === null) {
    return PlugIcon;
  }
  return getChatToolIcon(toolName) === "web" ? GlobeIcon : PencilIcon;
};

const usePermissionViews = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const owner = { activeOrganizationId, userId };
  const programs = queryView(useQuery(agentPermissionsOptions(owner)));
  const steps = queryView(useQuery(standingToolGrantsOptions(owner)));
  useQueryViewError(programs, "PermissionList:query");
  useQueryViewError(steps, "PermissionList:query");
  return { programs, steps };
};

type PermissionViews = ReturnType<typeof usePermissionViews>;

/** A list that could not be read, also when older rows are still held. */
const failedRead = <TData, TError>(view: QueryView<TData, TError>) =>
  view.type === "error" ||
  (view.type === "items" && view.refetchError !== undefined)
    ? view.retry
    : undefined;

export const PermissionList = () => (
  <PermissionContent views={usePermissionViews()} />
);

const PermissionContent = ({
  views: { programs, steps },
}: {
  views: PermissionViews;
}) => {
  const t = useTranslations();
  const retryPrograms = failedRead(programs);
  const retrySteps = failedRead(steps);
  if (retryPrograms !== undefined || retrySteps !== undefined) {
    return (
      <RecoverableErrorStatus
        className="flex items-center justify-between gap-2 text-sm"
        message={t("settings.connections.permissions.loadFailed")}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              detached(
                Promise.all([retryPrograms?.(), retrySteps?.()]),
                "chat-agent-permissions.retry",
              )
            }
          >
            {t("common.tryAgain")}
          </Button>
        }
      />
    );
  }
  if (programs.type !== "items" || steps.type !== "items") {
    return <Loader size="sm" label={t("common.loading")} />;
  }
  const { permissions, organizationLimit } = programs.items;
  const { grants } = steps.items;
  if (permissions.length === 0 && grants.length === 0) {
    return (
      <p className="text-muted-foreground pt-2 text-sm">
        {t("settings.connections.permissions.empty")}
      </p>
    );
  }
  const limited = organizationLimit !== "none";
  return (
    <>
      <p className="text-muted-foreground pt-2 text-sm">
        {t("settings.connections.permissions.description")}
      </p>
      {grants.length > 0 && (
        <ul className="-mx-4">
          {grants.map((grant) => (
            <GrantRow key={grant.id} grant={grant} />
          ))}
        </ul>
      )}
      {permissions.length > 0 && (
        <>
          {limited && (
            <p className="text-muted-foreground flex items-center gap-2 text-sm">
              <LockIcon aria-hidden="true" className="size-4 shrink-0" />
              {t("admin.toolHints.setByOrganization")} ·{" "}
              {t("settings.connections.permissions.limited")}
            </p>
          )}
          <ul
            className={cn(
              "-mx-4",
              limited && "[&_[data-slot=rows-title]]:text-muted-foreground",
            )}
          >
            {permissions.map((permission) => (
              <PermissionRow key={permission.id} permission={permission} />
            ))}
          </ul>
        </>
      )}
    </>
  );
};

type SearchProps = { query: string; noMatch: ReactElement | false };

// Read once for the filter, including while its fold is closed.
const PermissionMatches = ({ query, noMatch }: SearchProps) => {
  const t = useTranslations();
  const grantTitle = useGrantTitle();
  const { programs, steps } = usePermissionViews();
  const label = t("settings.connections.browserSiteAllowed");
  const listNames = [label, t("chat.approval.alwaysAllow")];
  const searchNames = [...listNames, t("catalogue.toolNames.webSearch")];
  const permissions =
    programs.type === "items"
      ? programs.items.permissions.filter((permission) =>
          matchesConnectionQuery(query, [
            ...searchNames,
            CHAT_LOCAL_HARNESS_NAMES[permission.harness],
            t(actionKey(permission)),
          ]),
        )
      : [];
  const grants =
    steps.type === "items"
      ? steps.items.grants.filter((grant) =>
          matchesConnectionQuery(query, [
            ...listNames,
            grantTitle(grant),
            ...(grant.toolName === null ? [] : [STELLA]),
          ]),
        )
      : [];
  if (
    programs.type === "items" &&
    steps.type === "items" &&
    failedRead(programs) === undefined &&
    failedRead(steps) === undefined &&
    permissions.length === 0 &&
    grants.length === 0 &&
    // Only a list that holds nothing at all may say so.
    (programs.items.permissions.length > 0 ||
      steps.items.grants.length > 0 ||
      !matchesConnectionQuery(query, [
        ...searchNames,
        t("settings.connections.permissions.search"),
      ]))
  ) {
    return noMatch;
  }
  return (
    <SettingsSection>
      <SettingsFold label={label} defaultOpen whenClosed="unmount">
        <PermissionContent
          views={{
            programs:
              programs.type === "items"
                ? { ...programs, items: { ...programs.items, permissions } }
                : programs,
            steps:
              steps.type === "items"
                ? { ...steps, items: { ...steps.items, grants } }
                : steps,
          }}
        />
      </SettingsFold>
    </SettingsSection>
  );
};

export const AlwaysAllowed = (
  props: { defaultOpen?: boolean } | SearchProps,
) => {
  const t = useTranslations();
  if ("query" in props) {
    return <PermissionMatches {...props} />;
  }
  return (
    <SettingsSection>
      <SettingsFold
        label={t("settings.connections.browserSiteAllowed")}
        defaultOpen={props.defaultOpen}
        whenClosed="unmount"
      >
        <PermissionList />
      </SettingsFold>
    </SettingsSection>
  );
};
