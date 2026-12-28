import { lazy, Suspense } from "react";
import type { ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { getRouteApi, Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { CORRESPONDENCE_AUTH_CHECKS } from "@stll/api-contract/correspondence";
import type {
  CorrespondenceAuthenticatedSender,
  CorrespondenceDetailResponse,
  CorrespondenceFiler,
} from "@stll/api-contract/correspondence";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronDownIcon } from "@stll/ui/icons";

import { PageBackBar } from "@/components/page-back";
import { PageBackBarFace, PageBackIcon } from "@/components/page-back.pending";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { AttachmentFilingNotice } from "@/features/correspondence/attachment-filing-notice";
import { CorrespondenceAttachments } from "@/features/correspondence/correspondence-attachments";
import { DATA_BOX_DIRECTION_LABEL_KEYS } from "@/features/correspondence/data-box-direction";
import {
  DataBoxDates,
  DataBoxFacts,
  DataBoxParties,
} from "@/features/correspondence/data-box-envelope";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  CORRESPONDENCE_AUTH_LABEL_KEYS,
  correspondenceByIdOptions,
  uniqueCorrespondenceAddresses,
} from "@/lib/workspaces/queries/correspondence";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { selectAvailableWorkspaceViews } from "@/lib/workspaces/queries/views.logic";
import { correspondenceViewId } from "@/lib/workspaces/view-layout";
import { CorrespondenceAssigneeField } from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-assignee-field";
import { CorrespondenceProvenance } from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-provenance";
import {
  correspondenceProvenancePresentation,
  senderUnconfirmed,
} from "@/routes/_protected.workspaces/$workspaceId/-components/correspondence-provenance.logic";
import { UploadedSource } from "@/routes/_protected.workspaces/$workspaceId/-components/uploaded-mail-source";
import { useUpdateCorrespondence } from "@/routes/_protected.workspaces/$workspaceId/-mutations/correspondence";

import { sendingGap } from "./-correspondence-detail.logic";
import {
  CorrespondenceBody,
  CorrespondenceDetailActions,
  CorrespondenceDetailPending,
  CorrespondenceDetailShell,
  CorrespondenceFields,
  CorrespondenceHead,
  DetailField,
  HANDLING_BUTTON_VARIANT,
  handlingActionLabelKey,
} from "./-correspondence-detail.pending";

// Only a certified email record needs its envelope; its strings load with it.
const CertifiedEmailEnvelope = lazy(async () => {
  const m =
    await import("@/features/correspondence/certified-email/certified-email-envelope");
  return { default: m.CertifiedEmailEnvelope };
});

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
);

/** A filed message, or why it could not be read. */
export function CorrespondenceDetailPage() {
  const { workspaceId, correspondenceId } = routeApi.useParams({
    select: (params) => ({
      workspaceId: params.workspaceId,
      correspondenceId: params.correspondenceId,
    }),
  });
  const message = useQuery(
    correspondenceByIdOptions(workspaceId, correspondenceId),
  );
  const view = queryView(message);
  useQueryViewError(view, "CorrespondenceDetailPage:query");
  if (message.data !== undefined) {
    return <Message message={message.data} workspaceId={workspaceId} />;
  }
  if (view.type === "pending") {
    return <CorrespondenceDetailPending />;
  }
  return (
    <CorrespondenceDetailShell
      bar={<CorrespondenceBar titleRole="heading" workspaceId={workspaceId} />}
    >
      <QueryViewFeedback view={view} />
    </CorrespondenceDetailShell>
  );
}

type MessageProps = {
  message: CorrespondenceDetailResponse;
  workspaceId: string;
};

/** What it is about, who wrote to whom, its text and its files. */
const Message = ({ message, workspaceId }: MessageProps) => {
  const t = useTranslations();
  const { record, attachments } = message;
  return (
    <CorrespondenceDetailShell
      actions={<MessageActions record={record} workspaceId={workspaceId} />}
      bar={<CorrespondenceBar titleRole="label" workspaceId={workspaceId} />}
      title={
        <bdi dir="auto">{record.subject || t("emailViewer.noSubject")}</bdi>
      }
    >
      {record.source === "delivery" && (
        <SenderNotice sender={record.authenticatedSender} />
      )}
      {record.channel === "pec" && (
        <Suspense fallback={null}>
          <CertifiedEmailEnvelope envelope={record.certifiedEmail} />
        </Suspense>
      )}
      <MessageHead message={message} workspaceId={workspaceId} />
      {record.channel !== "data_box" && <MessageBody record={record} />}
      <AttachmentFilingNotice
        expected={record.dataBox?.expectedAttachmentCount}
        linked={attachments.length}
      />
      <CorrespondenceAttachments
        files={attachments.map(
          ({ entityId, filename, mediaType, byteSize }) => ({
            entityId,
            fileName: filename,
            mediaType,
            byteSize,
          }),
        )}
        workspaceId={workspaceId}
      />
    </CorrespondenceDetailShell>
  );
};

type MessageRecord = CorrespondenceDetailResponse["record"];

const MessageActions = ({
  record,
  workspaceId,
}: {
  record: MessageRecord;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const update = useUpdateCorrespondence();
  const canUpdate = usePermissions({ workspace: ["update"] });
  return (
    <CorrespondenceDetailActions>
      <CorrespondenceAssigneeField
        assigneeId={record.assigneeId}
        correspondenceId={record.id}
        workspaceId={workspaceId}
      />
      {canUpdate && (
        <Button
          disabled={update.isPending}
          disabledReason={t("common.saving")}
          onClick={() =>
            update.mutate({
              workspaceId,
              correspondenceId: record.id,
              type: "set_handling",
              handlingState: record.handlingState === "new" ? "handled" : "new",
            })
          }
          size="sm"
          variant={HANDLING_BUTTON_VARIANT[record.handlingState]}
        >
          {t(handlingActionLabelKey(record.handlingState))}
        </Button>
      )}
    </CorrespondenceDetailActions>
  );
};

/** Says before the text that the message may be forged. */
const SenderNotice = ({
  sender,
}: {
  sender: CorrespondenceAuthenticatedSender;
}) => {
  const t = useTranslations();
  return (
    senderUnconfirmed(sender) && (
      <p
        className="bg-warning/10 text-warning-foreground rounded-lg px-4 py-2 text-sm wrap-anywhere"
        role="status"
      >
        {t.rich("correspondence.senderUnconfirmed", {
          address: (chunks) => <bdi dir="ltr">{chunks}</bdi>,
          sender: sender.address,
        })}
      </p>
    )
  );
};

/** Who wrote to whom and when, with every other fact behind "Details". */
const MessageHead = ({ message, workspaceId }: MessageProps) => {
  const t = useTranslations();
  const { record } = message;
  const { originalSenderLabel } = correspondenceProvenancePresentation(record);
  return (
    <CorrespondenceHead
      from={
        <>
          <Address name={record.from.name} address={record.from.address} />
          {originalSenderLabel !== "emailViewer.from" && (
            <span className="block">{t(originalSenderLabel)}</span>
          )}
        </>
      }
      recipients={<Recipients record={record} />}
      {...(hasDataBoxDates(record)
        ? {}
        : { date: <MessageDate record={record} /> })}
    >
      {record.channel === "data_box" && hasDataBoxDates(record) && (
        <CorrespondenceFields>
          <DataBoxDates envelope={record.dataBox} />
        </CorrespondenceFields>
      )}
      <Collapsible>
        <CollapsibleTrigger render={<Button size="sm" variant="ghost" />}>
          {t("common.details")}
          <ChevronDownIcon
            aria-hidden
            className="transition-transform in-data-panel-open:rotate-180"
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-4 pt-2">
            <MessageDetails message={message} />
            <MessageFiling message={message} workspaceId={workspaceId} />
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </CorrespondenceHead>
  );
};

/** Whether the file states its own dates, which then stand for the page's. */
const hasDataBoxDates = ({ dataBox }: MessageRecord) =>
  dataBox !== null &&
  (dataBox.deliveredAt !== null || dataBox.acceptedAt !== null);

const RECIPIENT_LIST = { type: "conjunction" } as const;

const Recipients = ({ record }: { record: MessageRecord }) => {
  const t = useTranslations();
  const format = useFormatter();
  const names = (addresses: MessageRecord["to"]) =>
    format.list(
      uniqueCorrespondenceAddresses(addresses).map(
        ({ address, name }) => name || address,
      ),
      RECIPIENT_LIST,
    );
  const name = (chunks: ReactNode) => <bdi>{chunks}</bdi>;
  return (
    <span>
      {record.cc.length === 0
        ? t.rich("correspondence.sentTo", {
            name,
            recipients: names(record.to),
          })
        : t.rich("correspondence.sentToWithCopies", {
            copies: names(record.cc),
            name,
            recipients: names(record.to),
          })}
    </span>
  );
};

const useMessageTime = () => {
  const format = useFormatter();
  return (value: string) =>
    format.dateTime(new Date(value), MEDIUM_DATE_SHORT_TIME_FORMAT);
};

/** When it came; a sending long before that waits behind the date. */
const MessageDate = ({ record }: { record: MessageRecord }) => {
  const t = useTranslations();
  const time = useMessageTime();
  const received = time(record.receivedAt);
  return record.sentAt !== null && sendingGap(record) === "apart" ? (
    <DottedDetail
      detail={time(record.sentAt)}
      title={t("correspondence.sentAt")}
    >
      {received}
    </DottedDetail>
  ) : (
    received
  );
};

/** The addresses behind the names, and what identifies the message. */
const MessageDetails = ({
  message,
}: {
  message: CorrespondenceDetailResponse;
}) => {
  const t = useTranslations();
  const time = useMessageTime();
  const { dataBoxContacts, record } = message;
  if (record.channel === "data_box") {
    const direction =
      DATA_BOX_DIRECTION_LABEL_KEYS[record.dataBox.directionBasis];
    return (
      <>
        <p className="text-muted-foreground text-sm">
          {t("correspondence.dataBox.statedInFile")}
          {direction !== null && ` · ${t(direction)}`}
        </p>
        <CorrespondenceFields>
          <DataBoxParties
            contacts={dataBoxContacts}
            envelope={record.dataBox}
          />
          <DataBoxFacts envelope={record.dataBox} />
        </CorrespondenceFields>
      </>
    );
  }
  const named = (addresses: MessageRecord["to"]) =>
    addresses.some(({ name }) => name);
  return (
    <CorrespondenceFields>
      {named(record.to) && (
        <DetailField label={t("emailViewer.to")}>
          <AddressList addresses={record.to} />
        </DetailField>
      )}
      {named(record.cc) && (
        <DetailField label={t("emailViewer.cc")}>
          <AddressList addresses={record.cc} />
        </DetailField>
      )}
      {record.sentAt !== null && sendingGap(record) === "near" && (
        <DetailField label={t("correspondence.sentAt")}>
          {time(record.sentAt)}
        </DetailField>
      )}
      {record.messageId !== null && (
        <DetailField label={t("correspondence.dataBox.messageId")}>
          <bdi className="font-mono wrap-anywhere" dir="ltr">
            {record.messageId}
          </bdi>
        </DetailField>
      )}
    </CorrespondenceFields>
  );
};

const MessageBody = ({ record }: { record: MessageRecord }) => {
  const t = useTranslations();
  return (
    <CorrespondenceBody label={t("emailViewer.bodyTitle")}>
      {record.bodyHtml === null ? (
        <pre
          className="text-foreground font-sans text-base leading-7 wrap-break-word whitespace-pre-wrap"
          dir="auto"
        >
          {record.bodyText}
        </pre>
      ) : (
        <iframe
          className="h-[28rem] w-full rounded-sm border"
          referrerPolicy="no-referrer"
          sandbox=""
          // safe-html: sanitizeEmailBodyHtml in apps/api/src/lib/files/email-to-html.ts strips active content; the iframe sandbox omits script permission.
          srcDoc={record.bodyHtml}
          title={t("emailViewer.bodyTitle")}
        />
      )}
    </CorrespondenceBody>
  );
};

/** Who brought the message in, and what was checked on the way. */
const MessageFiling = ({ message, workspaceId }: MessageProps) => {
  const t = useTranslations();
  const { record, filers } = message;
  // The line about an upload names its uploader already.
  const uploader =
    record.source === "upload"
      ? filers.find((filer) => filer.type === "user")
      : undefined;
  const otherFilers = filers.filter((filer) => filer !== uploader);
  return (
    <>
      {record.source === "delivery" ? (
        <CorrespondenceProvenance record={record} />
      ) : (
        <UploadedSource
          channel={record.channel}
          signatureDomain={
            correspondenceProvenancePresentation(record).signatureDomain
          }
          sourceEntityId={record.sourceEntityId}
          uploader={uploader}
          workspaceId={workspaceId}
        />
      )}
      <CorrespondenceFields>
        {otherFilers.length > 0 && (
          <DetailField label={t("correspondence.filers")}>
            <ul className="space-y-1">
              {otherFilers.map((filer) => (
                <li
                  key={
                    filer.type === "user" ? filer.userId : filer.allowedSenderId
                  }
                >
                  <FilerName filer={filer} />
                </li>
              ))}
            </ul>
          </DetailField>
        )}
        {record.source === "delivery" && (
          <DetailField label={t("correspondence.deliveryAuthentication")}>
            <ul className="space-y-1">
              {CORRESPONDENCE_AUTH_CHECKS.map((check) => (
                <li key={check}>
                  <bdi dir="ltr">{check.toUpperCase()}</bdi>
                  {": "}
                  {t(
                    CORRESPONDENCE_AUTH_LABEL_KEYS[
                      record.authenticatedSender[check]
                    ],
                  )}
                </li>
              ))}
            </ul>
          </DetailField>
        )}
      </CorrespondenceFields>
    </>
  );
};

const FilerName = ({ filer }: { filer: CorrespondenceFiler }) => {
  const t = useTranslations();
  if (filer.type === "shared_mailbox") {
    return (
      <bdi dir="auto">
        {t("correspondence.sharedMailboxFiler", {
          address: filer.address,
          approver:
            filer.approvedByStatus === "deleted"
              ? t("tasks.deletedAccount")
              : (filer.approvedByName ?? t("correspondence.unknownApprover")),
        })}
      </bdi>
    );
  }
  return (
    <bdi>
      {filer.userStatus === "deleted"
        ? t("tasks.deletedAccount")
        : (filer.userName ?? t("common.unknownUser"))}
    </bdi>
  );
};

/**
 * Back to the matter's correspondence view, or the overview of a matter that
 * removed it. The arrow waits until the matter's views are read.
 */
const CorrespondenceBar = ({
  titleRole,
  workspaceId,
}: {
  /** The page's heading, unless the message's subject is there to be it. */
  titleRole: "heading" | "label";
  workspaceId: string;
}) => {
  const t = useTranslations();
  const viewIdQuery = useQuery({
    ...viewsOptions(workspaceId),
    select: (views) =>
      correspondenceViewId(selectAvailableWorkspaceViews(views)),
  });
  const viewIdView = queryView(viewIdQuery);
  useQueryViewError(viewIdView, "CorrespondenceBar:query");
  const viewId = viewIdView.type === "items" ? viewIdView.items : null;
  const label = t("correspondence.title");
  if (titleRole === "label" && viewId !== null) {
    return (
      <Link
        className="text-muted-foreground hover:text-foreground flex items-center gap-2 text-sm"
        params={{ workspaceId, viewId }}
        to="/workspaces/$workspaceId/$viewId"
        aria-label={t("correspondence.backToList")}
      >
        <PageBackIcon />
        {t("correspondence.allMessages")}
      </Link>
    );
  }
  if (viewId === null) {
    return (
      <>
        <PageBackBarFace title={label} titleRole={titleRole} />
        {viewIdView.type !== "pending" && (
          <div className="px-4 pt-3">
            <QueryViewFeedback view={viewIdView} />
          </div>
        )}
      </>
    );
  }
  return (
    <PageBackBar
      back={{
        label: t("correspondence.backToList"),
        link: (
          <Link
            params={{ workspaceId, viewId }}
            to="/workspaces/$workspaceId/$viewId"
          />
        ),
      }}
      title={label}
      titleRole={titleRole}
    />
  );
};

const Address = ({
  name,
  address,
}: {
  name: string | null;
  address: string;
}) => (
  <span>
    <bdi className="text-foreground" dir="auto">
      {name || address}
    </bdi>
    {name && (
      <>
        {" "}
        <span className="text-muted-foreground">
          &lt;<bdi dir="ltr">{address}</bdi>&gt;
        </span>
      </>
    )}
  </span>
);

const AddressList = ({
  addresses,
}: {
  addresses: { name: string | null; address: string }[];
}) => (
  <span className="flex flex-col gap-1">
    {uniqueCorrespondenceAddresses(addresses).map((address) => (
      <Address key={address.address.toLowerCase()} {...address} />
    ))}
  </span>
);
