import { useTranslations } from "use-intl";

import type { CorrespondenceDetailResponse } from "@stll/api-contract/correspondence";

import { CorrespondenceAttachments } from "@/features/correspondence/correspondence-attachments";

import { CorrespondenceBody } from "./-correspondence-detail.pending";

/** The text of a filed message, as plain text or as its sanitised HTML. */
export const MessageBody = ({
  record,
}: {
  record: Pick<CorrespondenceDetailResponse["record"], "bodyHtml" | "bodyText">;
}) => {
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

/** The files filed with a message. */
export const MessageAttachments = ({
  attachments,
  workspaceId,
}: {
  attachments: CorrespondenceDetailResponse["attachments"];
  workspaceId: string;
}) => (
  <CorrespondenceAttachments
    files={attachments.map(({ entityId, filename, mediaType, byteSize }) => ({
      entityId,
      fileName: filename,
      mediaType,
      byteSize,
    }))}
    workspaceId={workspaceId}
  />
);
