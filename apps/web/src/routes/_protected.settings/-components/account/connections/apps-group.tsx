import type { ReactNode } from "react";
import { useState } from "react";

import { useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { ListItemStatus } from "@stll/ui/list";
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
import { useResourceMutation } from "@/lib/workspace-realtime";
import {
  connectedAppsOptions,
  staleInactiveConnections,
} from "@/routes/_protected.settings/-queries/connections";

import {
  type AppGrant,
  appList,
  assistantFor,
  needsSetup,
} from "./app-list.logic";
import { AssistantRow } from "./assistant-row";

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
          ? t("settings.connections.restricted")
          : t("settings.connections.connectedAppsDescription")
      }
    >
      {connected.map(([key, group]) => (
        <ConnectedAppRow key={key} group={group} restricted={restricted} />
      ))}
      {standard.map((brand) => (
        <AssistantRow key={brand} brand={brand} restricted={restricted} />
      ))}
      {developerApps}
    </SettingsSection>
  );
};

type Group = ReturnType<typeof appList>["connected"][number][1];

const ConnectedAppRow = ({
  group,
  restricted,
}: {
  group: Group;
  restricted: boolean;
}) => {
  const { activeOrganizationId } = useAuthenticatedUser();
  const brand = assistantFor(group.brand);
  const setup =
    brand && needsSetup(group.grants, activeOrganizationId) && !restricted ? (
      <AssistantRow brand={brand} actionOnly restricted={restricted} />
    ) : null;
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const [first] = group.grants;
  if (!first) {
    return null;
  }
  if (group.grants.length === 1) {
    return (
      <GrantRow key={first.id} connection={first} group={group} setup={setup} />
    );
  }
  return (
    <>
      <SettingsRow
        media={
          group.brand && (
            <VerifiedClientMark brand={group.brand} className="size-4" />
          )
        }
        title={
          <span className="flex min-w-0 flex-col items-start gap-0.5">
            {group.name}
            <ListItemStatus tone="success">
              {t("settings.connections.hasAccess")}
            </ListItemStatus>
          </span>
        }
        description={group.grants
          .map(
            ({ organizationName }) =>
              organizationName && isolatedText(organizationName),
          )
          .filter(Boolean)
          .join(" · ")}
      >
        {setup}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {t("common.details")}
        </Button>
      </SettingsRow>
      {expanded &&
        group.grants.map((connection) => (
          <GrantRow
            key={connection.id}
            connection={connection}
            group={group}
            setup={null}
          />
        ))}
    </>
  );
};

const GrantRow = ({
  connection,
  group,
  setup,
}: {
  setup: ReactNode;
  connection: AppGrant;
  group: Group;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const clientName = group.name || t("consent.defaultClientName");
  const targets = connection.returnTargets
    ? format.list(connection.returnTargets)
    : "";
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
      ? isolatedText(connection.organizationName)
      : undefined,
    connected,
    timestamp,
  ]
    .filter(Boolean)
    .join(" · ");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const [isOpen, setIsOpen] = useState(false);

  const disconnect = useResourceMutation({
    resource: {
      mutation: "disconnectOAuthConnection",
      scope: { type: "organization" },
    },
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
      await queryClient.invalidateQueries(staleInactiveConnections);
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
          <span className="flex min-w-0 flex-col items-start gap-0.5">
            <DottedDetail
              title={t("settings.connections.accessTitle", { clientName })}
              detail={
                <>
                  {format.list(labels)}
                  <br />
                  {details}
                  {targets && (
                    <>
                      <br />
                      <bdi dir="ltr">{targets}</bdi>
                    </>
                  )}
                </>
              }
            >
              <bdi>{clientName}</bdi>
            </DottedDetail>
            {group.verified ? (
              <ListItemStatus tone="success">
                {t("settings.connections.hasAccess")}
              </ListItemStatus>
            ) : (
              <DottedDetail
                title={t("consent.unverifiedNamed")}
                detail={t("consent.unverifiedExplanation")}
              >
                <ListItemStatus
                  tone="warning"
                  className="text-start whitespace-normal"
                >
                  {t("consent.unverifiedNamed")}
                </ListItemStatus>
              </DottedDetail>
            )}
            {group.brand === null && targets && (
              <bdi
                className="text-muted-foreground max-w-full text-xs font-normal wrap-anywhere"
                dir="ltr"
              >
                {targets}
              </bdi>
            )}
            {(group.grants.length > 1 || setup !== null) && (
              <span className="text-muted-foreground text-xs font-normal">
                {details}
              </span>
            )}
          </span>
        }
      >
        {setup}
        <Button size="sm" variant="ghost" onClick={() => setIsOpen(true)}>
          {t("common.removeAccess")}
        </Button>
      </SettingsRow>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {t("settings.connections.disconnectConfirmTitle", { clientName })}
          </DialogTitle>
          <DialogDescription>
            {details} {targets && <bdi dir="ltr">{targets} </bdi>}
            {t("settings.connections.disconnectConfirmDescription")}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                loading={disconnect.isPending}
                onClick={() => {
                  disconnect.mutate();
                }}
                variant="destructive"
              >
                {t("common.removeAccess")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
