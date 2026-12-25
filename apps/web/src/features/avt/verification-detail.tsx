import * as React from "react";

import { useQuery } from "@tanstack/react-query";
/**
 * One verification of one document: waiting while it runs, the reason when it
 * failed, and the claims to review once it completed.
 */
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import { ArrowLeftIcon, PlayIcon, TriangleAlertIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { RunSizeConfirmDialog } from "@/components/usage/run-size-confirm-dialog";
import { ScopeMark, ScopeRefusalMessage } from "@/features/avt/paragraph-scope";
import { scopeParagraphs } from "@/features/avt/paragraph-scope.logic";
import { verificationRunOptions } from "@/features/avt/queries";
import { RunCarryOverControl } from "@/features/avt/run-carry-over";
import { RunHistoryPicker } from "@/features/avt/run-history-picker";
import type { VerificationRun } from "@/features/avt/types";
import { RUN_ERROR_KEYS } from "@/features/avt/types";
import { useStartVerification } from "@/features/avt/use-start-verification";
import { VerificationView } from "@/features/avt/verification-view";
import type { VerificationViewHandle } from "@/features/avt/verification-view";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceFilesOptions } from "@/lib/workspaces/queries/entities";

type VerificationDetailProps = {
  workspaceId: string;
  runId: string;
  /** The view's list; verifying again checks against it. */
  listId: string | null;
  onBack: () => void;
  onOpenRun: (runId: string) => void;
};

export const VerificationDetail = ({
  workspaceId,
  runId,
  listId,
  onBack,
  onOpenRun,
}: VerificationDetailProps) => {
  const t = useTranslations();
  const {
    data: run,
    isPending,
    isError,
  } = useQuery(verificationRunOptions(workspaceId, runId));
  const filesQuery = useQuery(workspaceFilesOptions(workspaceId));
  const filesView = queryView(filesQuery);
  useQueryViewError(filesView, "VerificationDetail:query");
  const files = filesView.type === "items" ? filesView.items : undefined;
  // The document as it stands now: an earlier run may pin a file field a
  // newer version replaced, and history and re-verification follow the
  // current one.
  const currentFile =
    run === undefined
      ? undefined
      : files?.find((file) => file.entityId === run.entityId);
  const documentName = currentFile?.name ?? null;
  // The carry control lives in the header; the claims it shows live in the
  // view below it.
  const view = React.useRef<VerificationViewHandle>(null);

  return (
    <>
      <QueryViewFeedback view={filesView} />
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onBack} size="sm" variant="ghost">
          <DirectionalIcon icon={ArrowLeftIcon} />
          {t("avt.runs.back")}
        </Button>
        {documentName !== null && (
          <Heading
            className="min-w-0 flex-1"
            level={2}
            variant="section"
            dir="auto"
          >
            <TruncatedText>{documentName}</TruncatedText>
          </Heading>
        )}
        {run !== undefined && <ScopeMark scope={run.scope} />}
        {run !== undefined && (
          // The run's date and what it carried wrap together, never apart.
          <div className="ms-auto flex items-center gap-1">
            {run.status === "completed" &&
              run.carryOver !== null &&
              run.carryOver.carriedCount + run.carryOver.notCarried.length >
                0 && (
                <RunCarryOverControl
                  carryOver={run.carryOver}
                  onOpenRun={onOpenRun}
                  onShowClaim={(claimId) => view.current?.showClaim(claimId)}
                />
              )}
            <RunHistoryPicker
              fileFieldId={currentFile?.fieldId ?? run.fileFieldId}
              listId={listId}
              onOpenRun={onOpenRun}
              run={run}
              workspaceId={workspaceId}
            />
          </div>
        )}
      </div>
      {isPending && <Skeleton className="h-40 w-full" />}
      {isError && (
        <p className="text-muted-foreground text-sm">
          {t("avt.runs.loadFailed")}
        </p>
      )}
      {run !== undefined && (
        <RunBody
          currentFileFieldId={currentFile?.fieldId ?? null}
          listId={listId}
          onOpenRun={onOpenRun}
          run={run}
          view={view}
          workspaceId={workspaceId}
        />
      )}
    </>
  );
};

type RunBodyProps = {
  workspaceId: string;
  run: VerificationRun;
  /** Null while the matter's files load or once the document is gone. */
  currentFileFieldId: string | null;
  listId: string | null;
  onOpenRun: (runId: string) => void;
  view: React.Ref<VerificationViewHandle>;
};

const RunBody = ({
  workspaceId,
  run,
  currentFileFieldId,
  listId,
  onOpenRun,
  view,
}: RunBodyProps) => {
  const t = useTranslations();
  const format = useFormatter();

  switch (run.status) {
    case "queued":
    case "running": {
      return (
        <div className="text-muted-foreground flex items-center gap-2 rounded-lg border p-4 text-sm">
          <Loader label={t("avt.runs.inProgress")} />
          {t("avt.runs.inProgress")}
        </div>
      );
    }
    case "failed": {
      return (
        <div className="space-y-3 rounded-lg border p-4">
          <Heading level={3} variant="label">
            {t("avt.runs.failedTitle")}
          </Heading>
          <p className="text-muted-foreground text-sm">
            {t(RUN_ERROR_KEYS[run.errorCode ?? "internal"])}
          </p>
          {listId !== null && currentFileFieldId !== null && (
            <VerifyAgain
              entityId={run.entityId}
              fileFieldId={currentFileFieldId}
              listId={listId}
              onOpenRun={onOpenRun}
              paragraphs={scopeParagraphs(run.scope)}
              workspaceId={workspaceId}
            />
          )}
        </div>
      );
    }
    case "completed": {
      const checkedAt = format.dateTime(
        Temporal.Instant.from(run.createdAt).epochMilliseconds,
        MEDIUM_DATE_SHORT_TIME_FORMAT,
      );
      return (
        <>
          <p className="text-muted-foreground text-xs">
            {t("avt.runs.evidencePinned", {
              count: run.evidence.facts.length,
              checkedAt,
            })}
          </p>
          {run.unreadParts.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border p-3 text-sm">
              <TriangleAlertIcon
                aria-hidden="true"
                className="text-warning size-4 shrink-0"
              />
              <span className="min-w-0 flex-1" role="status">
                {t("avt.runs.unreadParts", { count: run.unreadParts.length })}
              </span>
              {listId !== null && currentFileFieldId !== null && (
                <VerifyAgain
                  entityId={run.entityId}
                  fileFieldId={currentFileFieldId}
                  listId={listId}
                  onOpenRun={onOpenRun}
                  paragraphs={scopeParagraphs(run.scope)}
                  workspaceId={workspaceId}
                />
              )}
            </div>
          )}
          {/* "No claims" would overstate a run that left text unread; the
              line above says what it did not read. */}
          {run.claims.length === 0 ? (
            run.unreadParts.length === 0 && (
              <p className="text-muted-foreground text-sm">
                {run.scope.kind === "whole"
                  ? t("avt.runs.noClaims")
                  : t("avt.scope.noClaims")}
              </p>
            )
          ) : (
            <VerificationView ref={view} run={run} workspaceId={workspaceId} />
          )}
        </>
      );
    }
    default: {
      run.status satisfies never;
      return panic(`Unhandled verification status: ${String(run.status)}`);
    }
  }
};

type VerifyAgainProps = {
  workspaceId: string;
  listId: string;
  entityId: string;
  fileFieldId: string;
  /** The failed run's paragraph range, tried again as it was; null for the
   *  whole document. */
  paragraphs: string | null;
  onOpenRun: (runId: string) => void;
};

const VerifyAgain = ({
  workspaceId,
  listId,
  entityId,
  fileFieldId,
  paragraphs,
  onOpenRun,
}: VerifyAgainProps) => {
  const t = useTranslations();
  const canVerify = usePermissions({ entity: ["update"] });
  const verification = useStartVerification({
    workspaceId,
    listId,
    onStarted: onOpenRun,
  });
  const confirmation = verification.sizeConfirmation;
  const target = {
    entityId,
    fileFieldId,
    ...(paragraphs === null ? {} : { paragraphs }),
  };

  return (
    <>
      <Button
        disabled={!canVerify || verification.startingFor !== null}
        disabledReason={
          canVerify
            ? t("avt.documents.starting")
            : t("avt.documents.permissionRequired")
        }
        loading={verification.startingFor !== null}
        onClick={() => {
          detached(verification.start(target), "avt.verify-again");
        }}
        size="sm"
        variant="outline"
      >
        <PlayIcon />
        {t("avt.documents.verifyAgain")}
      </Button>
      {verification.scopeRefusal !== null && (
        <ScopeRefusalMessage refusal={verification.scopeRefusal.code} />
      )}
      <RunSizeConfirmDialog
        confirmLabel={t("common.verify")}
        detail={confirmation}
        onConfirm={() => {
          if (confirmation === null) {
            return;
          }
          detached(
            verification.start(
              confirmation.target,
              confirmation.estimatedUnits,
            ),
            "avt.confirm-verification-size",
          );
        }}
        onDismiss={verification.dismissSizeConfirmation}
        title={t("avt.documents.sizeConfirmTitle")}
      />
    </>
  );
};
