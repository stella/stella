import { useId, useRef } from "react";

import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { useIsMounted, useMountEffect } from "@stll/ui/effects";
import { formatFileSize } from "@stll/ui/file-size";
import { DownloadIcon } from "@stll/ui/icons";
import {
  List,
  ListGroup,
  ListGroupCount,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { ListItemMedia } from "@stll/ui/list-shell";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { DocumentIcon } from "@/components/document-icon";
import { offerDownload } from "@/components/inspector/file-download-service";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import Tooltip from "@/components/tooltip";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { apiUrl } from "@/lib/api-url";
import { roleOptions } from "@/lib/auth-queries";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { getExportFileName } from "@/lib/export-download";
import { fetchAuthenticatedDownload } from "@/lib/files/storage-fetch";
import { queryView, queryViewError } from "@/lib/query-view.logic";
import {
  FULL_DATE_MEDIUM_TIME_FORMAT,
  MEDIUM_DATE_FORMAT,
  MEDIUM_DATE_SHORT_TIME_FORMAT,
} from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { recoveryDraftsOptions } from "@/lib/workspaces/queries/entity-versions";
import type { RecoveryDraft } from "@/lib/workspaces/queries/entity-versions";

type DraftsTarget = {
  workspaceId: string;
  /** Null for the matter's drafts, those of deleted documents too. */
  entityId: string | null;
};

/**
 * The drafts this person may recover: their own, and as an administrator
 * everybody's, as the server decides. Over a document's versions they appear
 * only when there are some.
 */
export const RecoveryDrafts = (target: DraftsTarget) => {
  const role = queryView(useQuery(roleOptions));
  useQueryViewError(role, "RecoveryDrafts:role");
  if (role.type !== "items" || queryViewError(role) !== undefined) {
    return <QueryViewFeedback view={role} />;
  }
  return <DraftList {...target} role={role.items} />;
};

const DraftList = ({
  workspaceId,
  entityId,
  role,
}: DraftsTarget & { role: string }) => {
  const t = useTranslations();
  const format = useFormatter();
  const { activeOrganizationId, id } = useAuthenticatedUser();
  const client = useQueryClient();
  const options = recoveryDraftsOptions({
    workspaceId,
    entityId,
    organizationId: activeOrganizationId,
    userId: id,
    role,
  });
  const list = useInfiniteQuery(options);
  const view = queryView(list, {
    isEmpty: ({ pages }) => pages.every(({ drafts }) => drafts.length === 0),
  });
  useQueryViewError(view, "RecoveryDrafts:list");
  if (entityId === null && view.type === "empty") {
    return (
      <p className="text-muted-foreground text-sm">
        {t("fileDetail.recoveryDraftsEmpty")}
      </p>
    );
  }
  // A refusal after a permission change also hides previously loaded rows.
  if (view.type !== "items" || queryViewError(view) !== undefined) {
    return (
      <QueryViewFeedback
        message={t("fileDetail.recoveryDraftsFailed")}
        view={view}
      />
    );
  }
  // React can still be displaying a row when the cache records a refusal.
  const canDownload = (draft: RecoveryDraft) => {
    const current = client.getQueryState(roleOptions.queryKey);
    const listed = client.getQueryState(options.queryKey);
    return (
      current?.status === "success" &&
      current.data === role &&
      listed?.status === "success" &&
      listed.data?.pages.some(({ drafts }) => drafts.includes(draft)) === true
    );
  };
  const shown = view.items.pages.flatMap(({ drafts }) => drafts);
  const Row = entityId === null ? MatterDraftRow : DocumentDraftRow;
  return (
    <ListGroup className={cn(entityId !== null && "m-2")}>
      {/* The matter's page is named in the top bar. */}
      {entityId !== null && (
        <ListGroupHeader>
          <ListGroupHeading>
            <ListGroupTitle>
              {t("fileDetail.recoveryDrafts")}
              {!list.hasNextPage && (
                <ListGroupCount count={format.number(shown.length)} />
              )}
            </ListGroupTitle>
          </ListGroupHeading>
        </ListGroupHeader>
      )}
      <List>
        {shown.map((draft) => (
          <Row
            key={JSON.stringify([
              activeOrganizationId,
              id,
              workspaceId,
              entityId,
              draft.id,
            ])}
            canDownload={canDownload}
            draft={draft}
            entityId={entityId}
            workspaceId={workspaceId}
          />
        ))}
      </List>
      {list.hasNextPage && (
        <Button
          className="w-fit"
          disabled={list.isFetching}
          disabledReason={t("common.loading")}
          loading={list.isFetchingNextPage}
          onClick={() =>
            detached(list.fetchNextPage(), "recovery-drafts.next-page")
          }
          size="sm"
          type="button"
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
    </ListGroup>
  );
};

type DraftRowProps = DraftsTarget & {
  draft: RecoveryDraft;
  canDownload: (draft: RecoveryDraft) => boolean;
};

const useDraftDownload = ({
  canDownload,
  draft,
  entityId,
  workspaceId,
}: DraftRowProps) => {
  const t = useTranslations();
  const failure = t("workspaces.files.downloadFailed");
  const flight = useSingleFlight();
  const isMounted = useIsMounted();
  const isCurrent = () => isMounted() && canDownload(draft);
  // A metadata warning's action retains the inspected bytes. Retire that
  // action when the row disappears, including on an access change.
  const warning = useRef<string | null>(null);
  const closeWarning = () => {
    if (warning.current !== null) {
      stellaToast.close(warning.current);
      warning.current = null;
    }
  };
  useMountEffect(() => closeWarning);
  const download = async () =>
    await flight.run(async () => {
      if (!isCurrent()) {
        return;
      }
      closeWarning();
      const result = await fetchAuthenticatedDownload({
        url: apiUrl(
          `/entities/${encodeURIComponent(workspaceId)}${entityId === null ? "" : `/entity/${encodeURIComponent(entityId)}`}/recovery-drafts/${encodeURIComponent(draft.id)}`,
        ),
      });
      if (!isCurrent()) {
        return;
      }
      if (result.isErr()) {
        notifyUserError(result.error, failure);
        return;
      }
      const { blob, contentDisposition } = result.value;
      const name = getExportFileName(contentDisposition);
      if (!name || blob.size !== draft.sizeBytes) {
        notifyUserProblem("expected", failure);
        return;
      }
      const offered = await Result.tryPromise(async () =>
        offerDownload(blob, name, isCurrent),
      );
      if (offered.isErr()) {
        notifyUserError(offered.error, failure);
        return;
      }
      warning.current = offered.value;
      if (!isCurrent()) {
        closeWarning();
      }
    });
  return { download, pending: flight.pending };
};

/** On the matter's page: the name, and until when it can be had. */
const MatterDraftRow = (props: DraftRowProps) => {
  const { draft } = props;
  const t = useTranslations();
  const format = useFormatter();
  const nameId = useId();
  const keptId = useId();
  const { download, pending } = useDraftDownload(props);
  return (
    <ListItem>
      <ListItemMedia>
        <DocumentIcon className="size-4" fileName={draft.fileName} />
      </ListItemMedia>
      <ListItemContent>
        {/* The name shortens itself; cut here too, its focus ring would be. */}
        <ListItemTitle hint={false} id={nameId} lines="none">
          <DottedDetail
            detail={
              <>
                <p>
                  {t("fileDetail.recoveryDraftSavedAt", {
                    savedAt: format.dateTime(
                      new Date(draft.checkpointedAt),
                      MEDIUM_DATE_SHORT_TIME_FORMAT,
                    ),
                  })}
                  {" · "}
                  {formatFileSize(draft.sizeBytes, format)}
                </p>
                {draft.startedFromVersion !== null && (
                  <p>
                    {t("fileDetail.recoveryDraftStartedFrom", {
                      version: draft.startedFromVersion,
                    })}
                  </p>
                )}
              </>
            }
            title={<BidiText>{draft.fileName}</BidiText>}
          >
            <TruncatedText className="block" hint={false} render={<BidiText />}>
              {draft.fileName}
            </TruncatedText>
          </DottedDetail>
        </ListItemTitle>
        <ListItemDescription id={keptId}>
          <Tooltip
            content={format.dateTime(
              new Date(draft.expiresAt),
              FULL_DATE_MEDIUM_TIME_FORMAT,
            )}
            render={<span />}
          >
            {t("fileDetail.recoveryDraftKeptUntil", {
              keptUntil: format.dateTime(
                new Date(draft.expiresAt),
                MEDIUM_DATE_FORMAT,
              ),
            })}
          </Tooltip>
        </ListItemDescription>
      </ListItemContent>
      <ListItemActions>
        <Button
          aria-describedby={`${nameId} ${keptId}`}
          disabled={pending}
          disabledReason={t("common.downloading")}
          loading={pending}
          onClick={() => detached(download(), "recovery-drafts.download")}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("common.download")}
        </Button>
      </ListItemActions>
    </ListItem>
  );
};

/** Over a document's versions. */
const DocumentDraftRow = (props: DraftRowProps) => {
  const { draft } = props;
  const t = useTranslations();
  const format = useFormatter();
  const nameId = useId();
  const detailsId = useId();
  const saved = new Date(draft.checkpointedAt);
  const expires = new Date(draft.expiresAt);
  const { download, pending } = useDraftDownload(props);
  return (
    <ListItem>
      <ListItemContent>
        <ListItemTitle id={nameId}>
          <BidiText>{draft.fileName}</BidiText>
        </ListItemTitle>
        <ListItemDescription id={detailsId}>
          <Tooltip
            content={format.dateTime(saved, FULL_DATE_MEDIUM_TIME_FORMAT)}
            render={<span />}
          >
            {format.dateTime(saved, MEDIUM_DATE_SHORT_TIME_FORMAT)}
          </Tooltip>
          {" · "}
          {formatFileSize(draft.sizeBytes, format)}
        </ListItemDescription>
        {draft.startedFromVersion !== null && (
          <ListItemDescription>
            {t("fileDetail.recoveryDraftStartedFrom", {
              version: draft.startedFromVersion,
            })}
          </ListItemDescription>
        )}
        <ListItemDescription variant="paragraph">
          <Tooltip
            content={format.dateTime(expires, FULL_DATE_MEDIUM_TIME_FORMAT)}
            render={<span />}
          >
            {t("fileDetail.recoveryDraftExpiry", {
              expiresAt: format.dateTime(
                expires,
                MEDIUM_DATE_SHORT_TIME_FORMAT,
              ),
            })}
          </Tooltip>
        </ListItemDescription>
      </ListItemContent>
      <ListItemActions>
        <Button
          aria-describedby={`${nameId} ${detailsId}`}
          aria-label={t("common.download")}
          disabled={pending}
          disabledReason={t("common.downloading")}
          loading={pending}
          onClick={() => detached(download(), "recovery-drafts.download")}
          size="icon-sm"
          tooltip={t("common.download")}
          type="button"
          variant="ghost"
        >
          <DownloadIcon />
        </Button>
      </ListItemActions>
    </ListItem>
  );
};
