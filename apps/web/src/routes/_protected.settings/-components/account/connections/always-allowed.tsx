import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { chatKeys } from "@/features/chat/chat-query-contract";
import { useMessageLocale } from "@/i18n/message-locale";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { SettingsFold } from "@/routes/_protected.settings/-components/settings-fold";

const PermissionRow = ({ permission }: { permission: StandingPermission }) => {
  const t = useTranslations();
  const client = useQueryClient();
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const remove = useMutation({
    mutationFn: removeStandingPermission,
    retry: false,
    onSuccess: async () =>
      await client.invalidateQueries({
        queryKey: chatKeys.agentPermissions(activeOrganizationId, id),
      }),
  });
  const direction = getUiLocaleDirection(useMessageLocale());
  const program = CHAT_LOCAL_HARNESS_NAMES[permission.harness];
  const title =
    permission.harness === "codex"
      ? t("settings.connections.permissions.open")
      : t("settings.connections.permissions.search");
  return (
    <ItemRow
      media={{ type: "icon", icon: GlobeIcon }}
      title={title}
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

export const PermissionList = () => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery(agentPermissionsOptions({ activeOrganizationId, userId })),
  );
  useQueryViewError(view, "PermissionList:query");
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

export const AlwaysAllowed = ({ defaultOpen }: { defaultOpen?: boolean }) => {
  const t = useTranslations();
  return (
    <SettingsFold
      label={t("settings.connections.browserSiteAllowed")}
      defaultOpen={defaultOpen}
      whenClosed="unmount"
    >
      <PermissionList />
    </SettingsFold>
  );
};
