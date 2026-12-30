import { lazy, Suspense, useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import type { CorrespondenceListResponse } from "@stll/api-contract/correspondence";
import { isolatedText } from "@stll/api-contract/display-name";
import { Badge } from "@stll/ui/badge";
import { Button } from "@stll/ui/button";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import { Heading } from "@stll/ui/heading";
import { EllipsisIcon, PlusIcon } from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";
import {
  Popover,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";
import { cn } from "@stll/ui/utils";

import { CopyControl } from "@/components/copy-control";
import { EmptyScreenShell } from "@/components/empty-screen";
import { MailPreview } from "@/components/empty-screen-scenes";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { Timestamp } from "@/components/timestamp";
import { DATA_BOX_DIRECTION_LABEL_KEYS } from "@/features/correspondence/data-box-direction";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { describeUserError } from "@/lib/errors/user-toast";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  CORRESPONDENCE_PAGE_SIZE,
  CORRESPONDENCE_STATE_LABEL_KEYS,
  correspondenceAddressOptions,
  correspondenceInfiniteOptions,
  uniqueCorrespondenceAddresses,
} from "@/lib/workspaces/queries/correspondence";
import { CorrespondenceDrops } from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-drops";
import {
  correspondenceProvenancePresentation,
  senderUnconfirmed,
} from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-provenance.logic";
import {
  CorrespondenceViewBody,
  CorrespondenceViewSkeleton,
  MatterAddressFrame,
  MatterAddressPending,
} from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-view.pending";
import {
  useRevokeCorrespondenceAddress,
  useRotateCorrespondenceAddress,
} from "@/routes/_protected.workspaces/$workspaceId/-mutations/correspondence";

// Only a certified email record needs its chip; its strings load with it.
const CertifiedEmailKindChip = lazy(async () => {
  const m =
    await import("@/features/correspondence/certified-email/certified-email-envelope");
  return { default: m.CertifiedEmailKindChip };
});

/**
 * Body of a matter's correspondence view: whether anything waits, the
 * matter's inbound address, its messages, and the messages that could not be
 * filed. Each message opens its own page.
 */
export const CorrespondenceView = ({
  workspaceId,
}: {
  workspaceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const messages = useInfiniteQuery(
    correspondenceInfiniteOptions(workspaceId, CORRESPONDENCE_PAGE_SIZE),
  );
  const view = queryView(messages);
  useQueryViewError(view, "CorrespondenceView:query");
  const title = <h1 className="sr-only">{t("correspondence.title")}</h1>;
  if (view.type === "pending") {
    return (
      <>
        {title}
        <CorrespondenceViewSkeleton />
      </>
    );
  }
  const items =
    view.type === "items"
      ? view.items.pages.flatMap((page) => page.items)
      : null;
  const newCount =
    items?.filter(({ handlingState }) => handlingState === "new").length ?? 0;
  // Only a read that succeeded may say that nothing has come.
  const isEmpty = items?.length === 0 && queryViewError(view) === undefined;
  return (
    <>
      {(items === null || isEmpty) && title}
      <CorrespondenceViewBody>
        {isEmpty ? (
          <NoCorrespondence workspaceId={workspaceId} />
        ) : (
          <>
            <div className="flex flex-col gap-1">
              {items !== null && (
                <Heading level={1} variant="title">
                  {newCount === 0
                    ? t("correspondence.title")
                    : t("correspondence.newMessages", {
                        count: newCount,
                        // Pages not read yet may hold more.
                        shown: `${format.number(newCount)}${messages.hasNextPage ? "+" : ""}`,
                      })}
                </Heading>
              )}
              <MatterAddress workspaceId={workspaceId} />
            </div>
            <QueryViewFeedback
              onRetry={
                messages.isFetchNextPageError
                  ? messages.fetchNextPage
                  : undefined
              }
              view={view}
            />
            {items !== null && items.length > 0 && (
              <CorrespondenceList items={items} workspaceId={workspaceId} />
            )}
            {messages.hasNextPage && (
              <div className="flex justify-center">
                <Button
                  disabled={messages.isFetchingNextPage}
                  disabledReason={t("common.loading")}
                  onClick={() =>
                    detached(
                      messages.fetchNextPage(),
                      "correspondence.fetch-next-page",
                    )
                  }
                  variant="ghost"
                >
                  {t("common.loadMore")}
                </Button>
              </div>
            )}
          </>
        )}
        {/* One place for both, so it stays open when the first message comes. */}
        <CorrespondenceDrops workspaceId={workspaceId} />
      </CorrespondenceViewBody>
    </>
  );
};

type ListedCorrespondence = CorrespondenceListResponse["items"][number];

const useMatterAddress = (workspaceId: string) => {
  const t = useTranslations();
  const query = useQuery(correspondenceAddressOptions(workspaceId));
  const rotate = useRotateCorrespondenceAddress();
  const canUpdate = usePermissions({ workspace: ["update"] });
  return {
    query,
    canCreate: canUpdate && query.data?.status === "configured",
    canUpdate,
    creating: rotate.isPending ? t("common.saving") : undefined,
    create: () => rotate.mutate({ workspaceId, errorOwner: "toast" }),
  };
};

/** The address that files an email here, to copy or to read in full. */
const MatterAddress = ({
  main = false,
  workspaceId,
}: {
  /** Whether copying it is the page's main action. */
  main?: boolean;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const { canCreate, canUpdate, create, creating, query } =
    useMatterAddress(workspaceId);
  const view = queryView(query);
  switch (view.type) {
    case "pending":
      return <MatterAddressPending />;
    case "error":
      return <QueryViewFeedback view={view} />;
    case "empty":
      return null;
    case "items":
      break;
  }
  if (view.items.status === "unconfigured") {
    return (
      <p className="text-muted-foreground text-sm">
        {t("correspondence.inboundNotConfigured")}
      </p>
    );
  }
  const { address } = view.items;
  // Another may have replaced it: the known one must not be handed out, and
  // creating, replacing or ending one would act on an address nobody has seen.
  if (queryViewError(view) !== undefined) {
    return <QueryViewFeedback view={view} />;
  }
  if (address === null) {
    return (
      <MatterAddressFrame label={t("correspondence.noAddress")}>
        {canCreate && (
          <Button
            disabled={creating !== undefined}
            disabledReason={creating}
            onClick={create}
            size={main ? "default" : "sm"}
            variant={main ? "default" : "ghost"}
          >
            <PlusIcon />
            {t("correspondence.createAddress")}
          </Button>
        )}
      </MatterAddressFrame>
    );
  }
  return (
    <MatterAddressFrame>
      <CopyControl
        // The label, not the button's box, stands on the page's edge.
        className={cn(!main && "-ms-2.5")}
        label={t("correspondence.copyAddress")}
        size={main ? "default" : "sm"}
        text={address}
        variant={main ? "default" : "ghost"}
      />
      <AddressDetails
        address={address}
        canUpdate={canUpdate}
        // A question asked about one address never acts on the next.
        key={address}
        workspaceId={workspaceId}
      />
    </MatterAddressFrame>
  );
};

type AddressChange = "rotate" | "revoke";

/**
 * The whole address, and for who may change it, replacing or ending it: rare,
 * and neither can be undone.
 */
const AddressDetails = ({
  address,
  canUpdate,
  workspaceId,
}: {
  address: string;
  canUpdate: boolean;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const [shown, setShown] = useState(false);
  const [asked, setAsked] = useState<AddressChange | null>(null);
  const rotate = useRotateCorrespondenceAddress();
  const revoke = useRevokeCorrespondenceAddress();
  const ask = (change: AddressChange) => {
    setShown(false);
    setAsked(change);
  };
  const question = {
    cancelLabel: t("common.cancel"),
    describeFailure: (error: unknown) =>
      describeUserError(error, t("errors.actionFailed")),
    onOpenChange: (open: boolean) => {
      if (!open) {
        setAsked(null);
      }
    },
  };
  return (
    <>
      <Popover onOpenChange={setShown} open={shown}>
        <PopoverTrigger
          render={
            <Button
              aria-label={t("correspondence.addressTitle")}
              size="icon-sm"
              variant="ghost"
            />
          }
        >
          <EllipsisIcon />
        </PopoverTrigger>
        <PopoverPanel align="start" className="w-80 max-w-[calc(100vw-2rem)]">
          <PopoverTitle size="sm">
            {t("correspondence.addressTitle")}
          </PopoverTitle>
          <p className="font-mono text-sm break-all select-text" dir="ltr">
            {address}
          </p>
          {canUpdate && (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => ask("rotate")} size="sm" variant="outline">
                {t("correspondence.rotateAddress")}
              </Button>
              <Button onClick={() => ask("revoke")} size="sm" variant="ghost">
                {t("correspondence.revokeAddress")}
              </Button>
            </div>
          )}
        </PopoverPanel>
      </Popover>
      <DestructiveConfirm
        {...question}
        confirmLabel={t("correspondence.rotateAddress")}
        description={t("correspondence.rotateConsequence")}
        onConfirm={async () => {
          await rotate.mutateAsync({ workspaceId, errorOwner: "dialog" });
          return "done";
        }}
        open={asked === "rotate"}
        title={t("correspondence.rotateTitle", { address })}
      />
      <DestructiveConfirm
        {...question}
        confirmLabel={t("correspondence.revokeAddress")}
        description={t("correspondence.revokeConsequence")}
        onConfirm={async () => {
          await revoke.mutateAsync({ workspaceId });
          return "done";
        }}
        open={asked === "revoke"}
        title={t("correspondence.revokeTitle", { address })}
      />
    </>
  );
};

/** What stands here before the first message: how one gets here. */
const NoCorrespondence = ({ workspaceId }: { workspaceId: string }) => {
  const t = useTranslations();
  return (
    <EmptyScreenShell
      description={t("correspondence.emptyDescription")}
      preview={<MailPreview />}
    >
      <MatterAddress main workspaceId={workspaceId} />
    </EmptyScreenShell>
  );
};

const CorrespondenceList = ({
  items,
  workspaceId,
}: {
  items: readonly ListedCorrespondence[];
  workspaceId: string;
}) => {
  const t = useTranslations();
  return (
    <List>
      {items.map((item) => (
        <ListItem
          key={item.id}
          render={
            <Link
              params={{ workspaceId, correspondenceId: item.id }}
              to="/workspaces/$workspaceId/correspondence/$correspondenceId"
            />
          }
        >
          <ListItemContent>
            <span className="flex min-w-0 items-baseline gap-2">
              <ListItemTitle className="min-w-0">
                <OtherParty record={item} />
              </ListItemTitle>
              {isSenderOnlyStated(item) && (
                <span className="text-muted-foreground shrink-0 text-xs">
                  {t("correspondence.senderNotVerified")}
                </span>
              )}
            </span>
            <ListItemDescription>
              {item.subject || t("emailViewer.noSubject")}
            </ListItemDescription>
            <SenderCaution record={item} />
            <SentWith coverings={item.coverings.items} />
          </ListItemContent>
          <ListItemActions>
            <span className="flex flex-col items-end gap-1 sm:flex-row-reverse sm:items-center sm:gap-4">
              <Timestamp
                className="text-muted-foreground text-xs"
                value={item.receivedAt}
              />
              <span className="flex items-center gap-2">
                {item.channel === "data_box" && (
                  <Badge>{t("correspondence.dataBox.channel")}</Badge>
                )}
                {item.channel === "pec" && (
                  <Suspense fallback={null}>
                    <CertifiedEmailKindChip kind={item.certifiedEmail.kind} />
                  </Suspense>
                )}
                {item.handlingState === "new" && (
                  <ListItemStatus tone="warning">
                    {t(CORRESPONDENCE_STATE_LABEL_KEYS.new)}
                  </ListItemStatus>
                )}
              </span>
            </span>
          </ListItemActions>
        </ListItem>
      ))}
    </List>
  );
};

/** The opened message says in full what the row only marks. */
const isSenderOnlyStated = (record: ListedCorrespondence) =>
  record.channel !== "data_box" &&
  correspondenceProvenancePresentation(record).originalSenderLabel !==
    "emailViewer.from";

/** Says that the checks on the sender named above it failed. */
const SenderCaution = ({ record }: { record: ListedCorrespondence }) => {
  const t = useTranslations();
  if (record.channel === "data_box" || isSenderOnlyStated(record)) {
    return null;
  }
  return (
    record.source === "delivery" &&
    senderUnconfirmed(record.authenticatedSender) && (
      <ListItemDescription variant="paragraph">
        {t.rich("correspondence.senderUnconfirmed", {
          address: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          sender: record.authenticatedSender.address,
        })}
      </ListItemDescription>
    )
  );
};

/** Who sent something of their own with the message; its page shows it. */
const SentWith = ({
  coverings,
}: {
  coverings: ListedCorrespondence["coverings"]["items"];
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (coverings.length === 0) {
    return null;
  }
  return (
    <ListItemDescription>
      {t.rich("correspondence.forwardedBy", {
        // Each name on its own, so the list keeps the page's direction.
        address: (chunks) => <span>{chunks}</span>,
        sender: format.list(
          uniqueCorrespondenceAddresses(coverings.map(({ from }) => from)).map(
            ({ address, name }) => isolatedText(name || address),
          ),
          NAME_LIST,
        ),
      })}
    </ListItemDescription>
  );
};

const NAME_LIST = { type: "conjunction" } as const;

/** Who wrote, or for a message the firm sent itself, whom it went to. */
const OtherParty = ({ record }: { record: ListedCorrespondence }) => {
  const t = useTranslations();
  const format = useFormatter();
  const sentLabel =
    record.channel === "data_box"
      ? DATA_BOX_DIRECTION_LABEL_KEYS[record.dataBox.directionBasis]
      : null;
  if (sentLabel === null) {
    return <bdi>{record.from.name || record.from.address}</bdi>;
  }
  return (
    <>
      {t.rich("correspondence.sentTo", {
        name: (chunks) => <bdi>{chunks}</bdi>,
        recipients: format.list(
          uniqueCorrespondenceAddresses(record.to).map(
            ({ address, name }) => name || address,
          ),
          NAME_LIST,
        ),
      })}
    </>
  );
};
