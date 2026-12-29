import { useTranslations } from "use-intl";

import type { CorrespondenceDetailResponse } from "@stll/api-contract/correspondence";
import { cn } from "@stll/ui/utils";

import { CorrespondenceAttachments } from "@/features/correspondence/correspondence-attachments";

import { CorrespondenceBody } from "./-correspondence-detail.pending";

/** The frame scrolls, so its height follows the room its place has. */
const FRAME_HEIGHT = {
  page: "h-[28rem]",
  row: "h-48",
} as const;

/**
 * The text of a filed message, as plain text or as its sanitised HTML. The
 * HTML wins: a mail's plain part may lack a strike-through, a table or all of
 * its words.
 */
export const MessageBody = ({
  place,
  record,
}: {
  place: keyof typeof FRAME_HEIGHT;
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
          className={cn("w-full rounded-sm border", FRAME_HEIGHT[place])}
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
