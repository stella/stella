import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { CorrespondenceCoverings as Coverings } from "@stll/api-contract/correspondence";
import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { ChevronDownIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { correspondenceByIdOptions } from "@/lib/workspaces/queries/correspondence";

import { MessageAttachments, MessageBody } from "./-message-body";

/** What forwarders sent with an original: one closed row for each. */
export const CorrespondenceCoverings = ({
  coverings: { items, total },
  workspaceId,
}: {
  coverings: Coverings;
  workspaceId: string;
}) => {
  const t = useTranslations();
  if (total === 0) {
    return null;
  }
  return (
    <section>
      <div className="divide-y border-y">
        {items.map((covering) => (
          <Covering
            covering={covering}
            key={covering.id}
            workspaceId={workspaceId}
          />
        ))}
      </div>
      {total > items.length && (
        <p className="text-muted-foreground pt-3 text-sm">
          {t("correspondence.sentWithShown", { shown: items.length, total })}
        </p>
      )}
    </section>
  );
};

type CoveringSummary = Coverings["items"][number];

const Covering = ({
  covering: { attachmentCount, excerpt, from, id, receivedAt },
  workspaceId,
}: {
  covering: CoveringSummary;
  workspaceId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  return (
    <Collapsible>
      <CollapsibleTrigger
        render={<Button className="w-full" variant="plain" />}
      >
        <span className="flex min-h-11 w-full items-center justify-between gap-4 py-3 text-start text-sm">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <span className="flex min-w-0 flex-col gap-0.5">
              <span className="font-medium wrap-anywhere">
                {t.rich("correspondence.forwardedBy", {
                  address: (chunks) => <bdi>{chunks}</bdi>,
                  sender: from.name || from.address,
                })}
              </span>
              {excerpt.trim() !== "" && (
                // Opening the row shows the whole text.
                <TruncatedText
                  className="text-muted-foreground in-data-panel-open:hidden"
                  dir="auto"
                  hint={false}
                  render={<span />}
                >
                  {excerpt}
                </TruncatedText>
              )}
            </span>
            <span className="text-muted-foreground flex shrink-0 gap-3 text-xs sm:flex-row-reverse">
              <time dateTime={receivedAt}>
                {format.dateTime(
                  new Date(receivedAt),
                  MEDIUM_DATE_SHORT_TIME_FORMAT,
                )}
              </time>
              {attachmentCount > 0 && (
                <span>
                  {t("workspaces.filesystem.fileCount", {
                    count: attachmentCount,
                  })}
                </span>
              )}
            </span>
          </span>
          <ChevronDownIcon
            aria-hidden
            className="text-muted-foreground size-4 shrink-0 transition-transform in-data-panel-open:rotate-180"
          />
        </span>
      </CollapsibleTrigger>
      {/* Mounted only while open, so a closed row reads nothing. */}
      <CollapsiblePanel hiddenUntilFound={false}>
        <div className="flex flex-col gap-4 pb-4">
          {from.name && (
            <p className="text-muted-foreground text-sm wrap-anywhere">
              <bdi dir="ltr">{from.address}</bdi>
            </p>
          )}
          <CoveringMessage correspondenceId={id} workspaceId={workspaceId} />
        </div>
      </CollapsiblePanel>
    </Collapsible>
  );
};

const CoveringMessage = ({
  correspondenceId,
  workspaceId,
}: {
  correspondenceId: string;
  workspaceId: string;
}) => {
  const message = useQuery(
    correspondenceByIdOptions(workspaceId, correspondenceId),
  );
  const view = queryView(message);
  useQueryViewError(view, "CorrespondenceCoverings:query");
  if (message.data === undefined) {
    return <QueryViewFeedback view={view} />;
  }
  const { attachments, record } = message.data;
  return (
    <>
      {(record.bodyHtml !== null || record.bodyText.trim() !== "") && (
        <MessageBody place="row" record={record} />
      )}
      <MessageAttachments attachments={attachments} workspaceId={workspaceId} />
    </>
  );
};
