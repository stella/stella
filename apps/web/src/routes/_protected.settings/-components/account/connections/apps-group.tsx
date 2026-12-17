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
import { ItemRow, RowsEmpty, RowsSection } from "@stll/ui/rows";
import { stellaToast } from "@stll/ui/toast";

import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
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
import type { ConnectedApp } from "@/routes/_protected.settings/-queries/connections";
import {
  connectedAppsKeys,
  connectedAppsOptions,
} from "@/routes/_protected.settings/-queries/connections";

/** Apps the user let into their account (OAuth consents: Claude, Cursor, the
 * CLI). Access is summarised as a count; the full list opens on demand, so a
 * long scope list can never widen the row. */
export type ConnectedAppsData = {
  all: readonly ConnectedApp[];
  visible: readonly ConnectedApp[];
};

export const useConnectedApps = (query: string): ConnectedAppsData => {
  const { id: userId } = useAuthenticatedUser();
  const { data } = useSuspenseQuery(connectedAppsOptions(userId));
  const visible = data.connections.filter((connection) =>
    matchesConnectionQuery(query, [
      connection.clientName ?? connection.clientId,
      connection.organizationName,
    ]),
  );
  return { all: data.connections, visible };
};

export const AppsGroup = ({
  apps: { all, visible },
}: {
  apps: ConnectedAppsData;
}) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <RowsSection
      title={t("settings.connections.connectedAppsTitle")}
      description={t("settings.connections.connectedAppsDescription")}
      count={all.length > 0 ? format.number(visible.length) : undefined}
    >
      {visible.map((connection) => (
        <ConnectedAppRow connection={connection} key={connection.id} />
      ))}
      {all.length === 0 && (
        <RowsEmpty message={t("settings.connections.connectedAppsEmpty")} />
      )}
    </RowsSection>
  );
};

const ConnectedAppRow = ({ connection }: { connection: ConnectedApp }) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const clientName = stripDirectionalControls(
    connection.clientName ?? connection.clientId,
  );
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
      <ItemRow
        media={{ type: "avatar", name: clientName }}
        title={clientName}
        description={details}
        help={{
          label: t("common.permissionCount", { count: labels.length }),
          title: t("settings.connections.accessTitle", { clientName }),
          content: format.list(labels),
        }}
        actions={[
          {
            kind: "button",
            label: t("common.disconnect"),
            onPress: () => setIsOpen(true),
          },
        ]}
      />
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>
            {t("settings.connections.disconnectConfirmTitle", { clientName })}
          </DialogTitle>
          <DialogDescription>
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
            {t("common.disconnect")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
