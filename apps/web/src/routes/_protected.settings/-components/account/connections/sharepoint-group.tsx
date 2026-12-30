import { useState } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { stripDirectionalControls } from "@stll/ui/bidi-text";
import { MicrosoftIcon } from "@stll/ui/brand-icons";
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
import { ItemRow, type RowAction, RowsSection } from "@stll/ui/rows";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  SHAREPOINT_ACCESS,
  SHAREPOINT_CONNECTION_STATE,
  SHAREPOINT_FILE_GRANT,
  type SharepointAccess,
  sharepointConnectionState,
  sharepointOffer,
  sharepointWriteGrantMissing,
} from "@/features/sharepoint/sharepoint-access.logic";
import {
  type SharepointAccessView,
  useSharepointAccess,
  useSharepointConnect,
  useSharepointDisconnect,
} from "@/features/sharepoint/sharepoint-hooks";
import { useFormatter, useRelativeTime } from "@/i18n/formatting-context";
import { matchesConnectionQuery } from "@/lib/account/connections.logic";
import { detached } from "@/lib/detached";
import { FULL_DATE_MEDIUM_TIME_FORMAT } from "@/lib/relative-time";

/** What the row shows: the gate's answer, or a read that failed. */
type SharepointRowState =
  | Exclude<SharepointAccess, { type: typeof SHAREPOINT_ACCESS.unavailable }>
  | { type: "failed"; retry: () => Promise<unknown> };

type EnabledRowState = Extract<
  SharepointRowState,
  { type: typeof SHAREPOINT_ACCESS.enabled }
>;

export type SharepointConnectionRow =
  | { visible: false }
  | { visible: true; state: SharepointRowState; access: SharepointAccessView };

const rowState = (access: SharepointAccessView): SharepointRowState | null => {
  if (sharepointOffer(access) !== "offered") {
    return null;
  }
  switch (access.type) {
    case "pending":
    case "empty":
      return null;
    case "error":
      return { type: "failed", retry: access.retry };
    case "items":
      return access.items.type === SHAREPOINT_ACCESS.unavailable
        ? { type: "failed", retry: access.retry }
        : access.items;
    default:
      access satisfies never;
      return panic("Unknown SharePoint gate view");
  }
};

/**
 * The member's SharePoint row, when the deployment offers SharePoint (or the
 * gate could not be read) and the row matches the search. Nothing is shown
 * while the gate is loading or when the deployment does not offer it.
 */
export const useSharepointConnectionRow = (
  query: string,
): SharepointConnectionRow => {
  const t = useTranslations();
  const access = useSharepointAccess();
  const state = rowState(access);
  if (state === null) {
    return { visible: false };
  }
  const accountLabel =
    state.type === SHAREPOINT_ACCESS.enabled
      ? (state.connection?.accountLabel ?? "")
      : "";
  return matchesConnectionQuery(query, [
    "Microsoft 365",
    t("sharepoint.title"),
    t("sharepoint.description"),
    accountLabel,
  ])
    ? { visible: true, state, access }
    : { visible: false };
};

/**
 * The member's own Microsoft connection for SharePoint and OneDrive. A failed
 * refetch keeps the last known row and says so, with a retry.
 */
export const SharepointGroup = ({
  state,
  access,
}: {
  state: SharepointRowState;
  access: SharepointAccessView;
}) => {
  const t = useTranslations();
  return (
    <>
      <RowsSection title={t("settings.connections.filesElsewhere")}>
        <SharepointRowContent state={state} />
      </RowsSection>
      {state.type !== "failed" && <QueryViewFeedback view={access} />}
    </>
  );
};

const SHAREPOINT_MEDIA = { type: "mark", icon: MicrosoftIcon } as const;

const SharepointRowContent = ({ state }: { state: SharepointRowState }) => {
  const t = useTranslations();
  const title = "Microsoft 365";
  switch (state.type) {
    case "failed":
      return (
        <ItemRow
          title={title}
          media={SHAREPOINT_MEDIA}
          state={{
            type: "error",
            message: t("common.somethingWentWrong"),
            recovery: {
              label: t("common.retry"),
              onRecover: () => detached(state.retry(), "sharepoint.retry"),
            },
          }}
        />
      );
    case SHAREPOINT_ACCESS.disabled:
      return (
        <ItemRow
          title={title}
          media={SHAREPOINT_MEDIA}
          description={[t("sharepoint.title"), t("sharepoint.askAdmin")].join(
            " · ",
          )}
        />
      );
    case SHAREPOINT_ACCESS.enabled:
      return <SharepointConnectionRowContent access={state} />;
    default:
      state satisfies never;
      return panic("Unknown SharePoint row state");
  }
};

const SharepointConnectionRowContent = ({
  access,
}: {
  access: EnabledRowState;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const connect = useSharepointConnect();
  const [open, setOpen] = useState(false);
  const disconnect = useSharepointDisconnect();
  const { connection } = access;
  const reconnect =
    sharepointConnectionState(connection) ===
    SHAREPOINT_CONNECTION_STATE.reconnectRequired;
  const connectAction = {
    kind: "button",
    label: reconnect ? t("common.reconnect") : t("common.connect"),
    pending: connect.isPending,
    onPress: () => connect.mutate({ capabilities: SHAREPOINT_FILE_GRANT.read }),
  } as const satisfies RowAction;
  // A member who connected before the organization allowed saving reads
  // only, until they give Microsoft the grant to save files too. Only a
  // working connection is asked, so this never meets a reconnect.
  const writeGrantMissing = sharepointWriteGrantMissing(access);
  const allowSavingAction = {
    kind: "button",
    label: t("sharepoint.write.allow"),
    pending: connect.isPending,
    onPress: () =>
      connect.mutate({ capabilities: SHAREPOINT_FILE_GRANT.write }),
  } as const satisfies RowAction;
  const disconnectAction = {
    kind: "button",
    label: t("common.disconnect"),
    onPress: () => setOpen(true),
  } as const satisfies RowAction;
  const title = "Microsoft 365";
  if (connection === null) {
    return (
      <ItemRow
        media={SHAREPOINT_MEDIA}
        title={title}
        description={t("sharepoint.title")}
        actions={[connectAction]}
      />
    );
  }
  let leadAction: RowAction | null = null;
  if (reconnect) {
    leadAction = connectAction;
  } else if (writeGrantMissing) {
    leadAction = allowSavingAction;
  }
  const account = connection.accountLabel
    ? stripDirectionalControls(connection.accountLabel)
    : t("settings.connections.connectedAgo", {
        time: `${relativeTime(connection.createdAt)} · ${format.dateTime(new Date(connection.createdAt), FULL_DATE_MEDIUM_TIME_FORMAT)}`,
      });
  return (
    <Dialog onOpenChange={setOpen} open={open}>
      <ItemRow
        media={SHAREPOINT_MEDIA}
        title={title}
        description={[
          t("sharepoint.title"),
          writeGrantMissing ? t("sharepoint.write.notGranted") : account,
        ].join(" · ")}
        status={
          reconnect
            ? { tone: "attention", label: t("sharepoint.reconnectRequired") }
            : { tone: "ok", label: t("common.connected") }
        }
        actions={
          leadAction === null
            ? [disconnectAction]
            : [leadAction, disconnectAction]
        }
      />
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t("sharepoint.disconnectTitle")}</DialogTitle>
          <DialogDescription>
            {t("sharepoint.disconnectDescription")}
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
                  disconnect.mutate(undefined, {
                    onSuccess: () => setOpen(false),
                  });
                }}
                variant="destructive"
              >
                {t("common.disconnect")}
              </Button>
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};
