import type { ReactElement } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { getUiLocaleDirection } from "@stll/locales";
import { Button } from "@stll/ui/button";
import { GlobeIcon, LockIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { ItemRow } from "@stll/ui/rows";
import { cn } from "@stll/ui/utils";

import { CHAT_LOCAL_HARNESS_NAMES } from "@/components/chat/chat-run-target-menu.logic";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import {
  agentPermissionsOptions,
  removeStandingPermission,
  type StandingPermission,
} from "@/features/chat/chat-agent-permissions";
import { useMessageLocale } from "@/i18n/message-locale";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { useResourceMutation } from "@/lib/workspace-realtime";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

const actionKey = (permission: StandingPermission) =>
  permission.harness === "codex"
    ? "settings.connections.permissions.open"
    : "settings.connections.permissions.search";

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
  const direction = getUiLocaleDirection(useMessageLocale());
  const program = CHAT_LOCAL_HARNESS_NAMES[permission.harness];
  return (
    <ItemRow
      media={{ type: "icon", icon: GlobeIcon }}
      title={t(actionKey(permission))}
      description={direction === "rtl" ? `\u200F${program}` : program}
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
          ariaLabel: t("settings.connections.permissions.remove", { program }),
          onPress: () => remove.mutate(permission.id),
          pending: remove.isPending,
        },
      ]}
    />
  );
};

const usePermissionView = () => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(agentPermissionsOptions({ activeOrganizationId, userId })),
  );
  useQueryViewError(view, "PermissionList:query");
  return view;
};

export const PermissionList = () => {
  const view = usePermissionView();
  return <PermissionContent view={view} />;
};

const PermissionContent = ({
  view,
}: {
  view: ReturnType<typeof usePermissionView>;
}) => {
  const t = useTranslations();
  if (
    view.type === "error" ||
    (view.type === "items" && view.refetchError !== undefined)
  ) {
    return (
      <RecoverableErrorStatus
        className="flex items-center justify-between gap-2 text-sm"
        message={t("settings.connections.permissions.loadFailed")}
        actions={
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              detached(view.retry(), "chat-agent-permissions.retry")
            }
          >
            {t("common.tryAgain")}
          </Button>
        }
      />
    );
  }
  if (view.type !== "items") {
    return <Loader size="sm" label={t("common.loading")} />;
  }
  const { permissions, organizationLimit } = view.items;
  if (permissions.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("settings.connections.permissions.empty")}
      </p>
    );
  }
  const limited = organizationLimit !== "none";
  return (
    <>
      <p className="text-muted-foreground flex items-center gap-2 text-sm">
        {limited ? (
          <>
            <LockIcon aria-hidden="true" className="size-4 shrink-0" />
            {t("admin.toolHints.setByOrganization")} ·{" "}
            {t("settings.connections.permissions.limited")}
          </>
        ) : (
          t("settings.connections.permissions.description")
        )}
      </p>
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
  );
};

type SearchProps = { query: string; noMatch: ReactElement | false };

// Read once for the filter, including while its fold is closed.
const PermissionMatches = ({ query, noMatch }: SearchProps) => {
  const t = useTranslations();
  const view = usePermissionView();
  const label = t("settings.connections.browserSiteAllowed");
  const names = [
    label,
    t("chat.approval.alwaysAllow"),
    t("catalogue.toolNames.webSearch"),
  ];
  const matches =
    view.type === "items"
      ? view.items.permissions.filter((permission) =>
          matchesConnectionQuery(query, [
            ...names,
            CHAT_LOCAL_HARNESS_NAMES[permission.harness],
            t(actionKey(permission)),
          ]),
        )
      : [];
  if (
    view.type === "items" &&
    view.refetchError === undefined &&
    matches.length === 0 &&
    !matchesConnectionQuery(query, [
      ...names,
      t("settings.connections.permissions.search"),
    ])
  ) {
    return noMatch;
  }
  return (
    <SettingsFold label={label} defaultOpen whenClosed="unmount">
      <PermissionContent
        view={
          view.type === "items"
            ? { ...view, items: { ...view.items, permissions: matches } }
            : view
        }
      />
    </SettingsFold>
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
    <SettingsFold
      label={t("settings.connections.browserSiteAllowed")}
      defaultOpen={props.defaultOpen}
      whenClosed="unmount"
    >
      <PermissionList />
    </SettingsFold>
  );
};
