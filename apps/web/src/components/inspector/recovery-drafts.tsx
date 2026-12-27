import { useId, useRef } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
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
import { stellaToast } from "@stll/ui/toast";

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
  const view = queryView(useQuery(options));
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
    const list = client.getQueryState(options.queryKey);
    return (
      current?.status === "success" &&
      current.data === role &&
      list?.status === "success" &&
      list.data?.includes(draft) === true
    );
  };
  return (
    <ListGroup className="m-2">
      <ListGroupHeader>
        <ListGroupHeading>
          <ListGroupTitle>
            {t("fileDetail.recoveryDrafts")}
            <ListGroupCount count={format.number(view.items.length)} />
          </ListGroupTitle>
        </ListGroupHeading>
      </ListGroupHeader>
      <List>
        {view.items.map((draft) => (
          <DraftRow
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
    </ListGroup>
  );
};

type DraftRowProps = DraftsTarget & {
  draft: RecoveryDraft;
  canDownload: (draft: RecoveryDraft) => boolean;
};

const DraftRow = ({
  canDownload,
  draft,
  entityId,
  workspaceId,
}: DraftRowProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const nameId = useId();
  const detailsId = useId();
  const saved = new Date(draft.checkpointedAt);
  const expires = new Date(draft.expiresAt);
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
          disabled={flight.pending}
          disabledReason={t("common.downloading")}
          loading={flight.pending}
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
