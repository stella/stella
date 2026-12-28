import type { ReactNode } from "react";
import { useState } from "react";

import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { AppWindowIcon } from "@stll/ui/icons";
import { ItemRow } from "@stll/ui/rows";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { VerifiedClientMark } from "@/components/oauth-consent/verified-client-mark";
import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  toOAuthScopeDisplayEntries,
  translateOAuthScopeEntry,
} from "@/lib/oauth-scopes";
import { FULL_DATE_MEDIUM_TIME_FORMAT } from "@/lib/relative-time";
import {
  connectedAppsKeys,
  connectedAppsOptions,
} from "@/routes/_protected.settings/-queries/connections";

import { type AppGrant, appList } from "./app-list.logic";
import { appMedia, AssistantRow } from "./assistant-row";

export const useConnectedApps = (query: string) => {
  const { id: userId, activeOrganizationId } = useAuthenticatedUser();
  const { data } = useSuspenseQuery(
    connectedAppsOptions(activeOrganizationId, userId),
  );
  return {
    ...appList(data.connections, query),
    restricted:
      "aiClientAccess" in data && data.aiClientAccess === "not_allowed",
  };
};

export const AppsGroup = ({
  apps: { connected, standard, restricted },
  developerApps,
}: {
  developerApps: ReactNode;
  apps: ReturnType<typeof useConnectedApps>;
}) => {
  const t = useTranslations();
  const title = t("settings.connections.connectedAppsTitle");
  return (
    <SettingsSection
      title={
        <DottedDetail
          title={title}
          detail={t("settings.connections.accessLimit")}
        >
          {title}
        </DottedDetail>
      }
      description={
        restricted
          ? t("consent.aiClientNotAllowed")
          : t("settings.connections.connectedAppsDescription")
      }
    >
      {connected.map(([key, group]) => (
        <ConnectedAppRow key={key} group={group} />
      ))}
      {standard.map((brand) => (
        <AssistantRow key={brand} brand={brand} restricted={restricted} />
      ))}
      {developerApps}
    </SettingsSection>
  );
};

type Group = ReturnType<typeof appList>["connected"][number][1];

const ConnectedAppRow = ({ group }: { group: Group }) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const [first] = group.grants;
  if (!first) {
    return null;
  }
  if (group.grants.length === 1) {
    return <GrantRow connection={first} group={group} />;
  }
  return (
    <>
      <ItemRow
        title={group.name}
        media={appMedia(group.brand)}
        badge={t("settings.connections.hasAccess")}
        actions={[
          {
            kind: "button",
            label: t("common.details"),
            expanded,
            onPress: () => setExpanded(!expanded),
          },
        ]}
      />
      {expanded &&
        group.grants.map((connection) => (
          <GrantRow key={connection.id} connection={connection} group={group} />
        ))}
    </>
  );
};

const GrantRow = ({
  connection,
  group,
}: {
  connection: AppGrant;
  group: Group;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const clientName = group.name;
  const labels = toOAuthScopeDisplayEntries(connection.scopes).map((entry) =>
    translateOAuthScopeEntry(t, entry),
  );
  const connected = t("settings.connections.connectedAgo", {
    time: relativeTime(connection.createdAt),
  });
  const timestamp = format.dateTime(
    new Date(connection.createdAt),
    FULL_DATE_MEDIUM_TIME_FORMAT,
  );
  const details = [
    connection.organizationName
      ? `\u2068${stripDirectionalControls(connection.organizationName)}\u2069`
      : undefined,
    connected,
    timestamp,
  ]
    .filter(Boolean)
    .join(" · ");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);

  const disconnect = useMutation({
    mutationFn: async () => {
      const response = await api.me["oauth-connections"]({
        consentId: connection.id,
      }).delete();

      return unwrapApiResponse(response);
    },
    onSuccess: async () => {
      stellaToast.add({
        title: t("settings.connections.disconnectSuccess", { clientName }),
        type: "success",
      });
      await queryClient.invalidateQueries({
        queryKey: connectedAppsKeys.all,
      });
      setIsOpen(false);
    },
    // On error the dialog stays open so the user keeps the per-app
    // context and can retry.
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"));
      analytics.captureError(error, {
        fingerprintKey: "DisconnectButton:failure",
        scope: { type: "handler", handlerId: "DisconnectButton:failure" },
      });
    },
  });

  return (
    <Dialog onOpenChange={setIsOpen} open={isOpen}>
      <SettingsRow
        media={
          group.grants.length === 1 ? (
            <span className="bg-muted flex size-8 shrink-0 items-center justify-center rounded-lg">
              {group.brand ? (
                <VerifiedClientMark brand={group.brand} className="size-4" />
              ) : (
                <AppWindowIcon aria-hidden="true" className="size-4" />
              )}
            </span>
          ) : undefined
        }
        title={
          <DottedDetail
            title={t("settings.connections.accessTitle", { clientName })}
            detail={
              <>
                {format.list(labels)}
                <br />
                {details}
              </>
            }
          >
            {clientName}
          </DottedDetail>
        }
        description={
          group.grants.length === 1
            ? t("settings.connections.hasAccess")
            : details
        }
      >
        <Button size="sm" variant="ghost" onClick={() => setIsOpen(true)}>
          {t("search.registryCredentialRemove")}
        </Button>
      </SettingsRow>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {t("settings.connections.disconnectConfirmTitle", { clientName })}
          </DialogTitle>
          <DialogDescription>
            {details}{" "}
            {t("settings.connections.disconnectConfirmDescription", {
              clientName,
            })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {t("common.cancel")}
          </DialogClose>
          <Button
            loading={disconnect.isPending}
            onClick={() => {
              disconnect.mutate();
            }}
            variant="destructive"
          >
            {t("search.registryCredentialRemove")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
