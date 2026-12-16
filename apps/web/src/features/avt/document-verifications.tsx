/**
 * The matter's documents, each with its latest verification, a way to start
 * one against the view's list, and whether the list reads it as testimony.
 */

import { useId, useState } from "react";

import { useQuery, useSuspenseQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { VerificationScopeRefusal } from "@stll/api-contract/verification-scope";
import { Button } from "@stll/ui/button";
import { FileCheckIcon, InfoIcon, PlayIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { ReviewStatusBadge } from "@stll/ui/review-status-badge";
import { Switch } from "@stll/ui/switch";
import { TruncatedText } from "@stll/ui/truncated-text";

import { RunSizeConfirmDialog } from "@/components/usage/run-size-confirm-dialog";
import {
  ParagraphRangeStart,
  ScopeMark,
  ScopeRefusalMessage,
} from "@/features/avt/paragraph-scope";
import {
  documentFileKey,
  latestVerificationsOptions,
} from "@/features/avt/queries";
import type { SourceKind, VerificationRunSummary } from "@/features/avt/types";
import { RUN_STATUS_LABEL_KEYS, RUN_STATUS_TONES } from "@/features/avt/types";
import {
  sourceKindOf,
  sourceKindsOptions,
  usePendingSourceKinds,
  useSetSourceKind,
} from "@/features/avt/use-source-kinds";
import type { VerificationTarget } from "@/features/avt/use-start-verification";
import { useStartVerification } from "@/features/avt/use-start-verification";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import type { WorkspaceFile } from "@/lib/workspaces/queries/entities";
import { workspaceFilesOptions } from "@/lib/workspaces/queries/entities";

type DocumentVerificationsProps = {
  workspaceId: string;
  listId: string;
  onOpenRun: (runId: string) => void;
};

export const DocumentVerifications = ({
  workspaceId,
  listId,
  onOpenRun,
}: DocumentVerificationsProps) => {
  const t = useTranslations();
  const { data: files } = useSuspenseQuery(workspaceFilesOptions(workspaceId));
  const verification = useStartVerification({
    workspaceId,
    listId,
    onStarted: onOpenRun,
  });
  const confirmation = verification.sizeConfirmation;
  const {
    data: latestByFile,
    isPending,
    isError,
    isRefetching,
    refetch,
  } = useQuery(
    latestVerificationsOptions({
      workspaceId,
      documents: files.map((file) => ({
        entityId: file.entityId,
        fileFieldId: file.fieldId,
      })),
    }),
  );

  // A document can hold several files; its kind belongs to the document.
  const documentIds = [...new Set(files.map((file) => file.entityId))];
  const kindsQuery = useQuery(
    sourceKindsOptions({ workspaceId, listId, documentIds }),
  );
  const kindsView = queryView(kindsQuery);
  useQueryViewError(kindsView, "DocumentVerifications:source-kinds");
  const kinds = kindsView.type === "items" ? kindsView.items : undefined;
  const setKind = useSetSourceKind({ workspaceId, listId });
  const pendingKinds = usePendingSourceKinds({ workspaceId, listId });
  // While a change is in flight the switch shows where it is going.
  const kindOf = (documentId: string): SourceKind | undefined =>
    pendingKinds.get(documentId) ??
    (kinds === undefined ? undefined : sourceKindOf(kinds, documentId));

  if (files.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("avt.documents.empty")}
      </p>
    );
  }

  // Until the statuses load, a row cannot tell "never verified" from
  // "running", so it offers no verdict and no Verify.
  const statusLoad: StatusLoad = latestLoadState({ isPending, isError });
  const sourceKindLoad: StatusLoad = latestLoadState({
    isPending: kindsView.type === "pending",
    isError: kindsView.type === "error",
  });

  return (
    <>
      {statusLoad === "failed" && (
        <div className="text-muted-foreground mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span>{t("avt.documents.statusLoadFailed")}</span>
          <Button
            loading={isRefetching}
            onClick={() => {
              detached(refetch(), "avt.refetch-latest-verifications");
            }}
            size="sm"
            variant="outline"
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {kindsView.type === "error" && (
        <div className="text-muted-foreground mb-3 flex flex-wrap items-center gap-2 text-sm">
          <span>{t("avt.documents.kindsLoadFailed")}</span>
          <Button
            loading={kindsQuery.isRefetching}
            onClick={() => {
              detached(kindsQuery.refetch(), "avt.refetch-source-kinds");
            }}
            size="sm"
            variant="outline"
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      <ul className="divide-y rounded-xl border">
        {files.map((file, index) => (
          <DocumentRow
            file={file}
            key={`${file.entityId}:${file.fieldId}`}
            explainsTestimony={index === 0}
            onSourceKindChange={(sourceKind) =>
              setKind.mutate({ documentId: file.entityId, sourceKind })
            }
            sourceKind={kindOf(file.entityId)}
            sourceKindLoad={sourceKindLoad}
            // One change per document at a time, so two clicks cannot race
            // to the server and land out of order.
            sourceKindPending={pendingKinds.has(file.entityId)}
            latest={
              latestByFile?.get(
                documentFileKey({
                  entityId: file.entityId,
                  fileFieldId: file.fieldId,
                }),
              ) ?? null
            }
            statusLoad={statusLoad}
            listId={listId}
            onOpenRun={onOpenRun}
            onVerify={(target) => {
              detached(verification.start(target), "avt.start-verification");
            }}
            scopeRefusal={
              verification.scopeRefusal?.target.entityId === file.entityId &&
              verification.scopeRefusal.target.fileFieldId === file.fieldId
                ? verification.scopeRefusal.code
                : null
            }
            onRangeEdit={verification.clearScopeRefusal}
            starting={
              verification.startingFor?.entityId === file.entityId &&
              verification.startingFor.fileFieldId === file.fieldId
            }
          />
        ))}
      </ul>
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

type StatusLoad = "loading" | "failed" | "loaded";

const latestLoadState = ({
  isPending,
  isError,
}: {
  isPending: boolean;
  isError: boolean;
}): StatusLoad => {
  if (isError) {
    return "failed";
  }
  return isPending ? "loading" : "loaded";
};

type DocumentRowProps = {
  latest: VerificationRunSummary | null;
  /** The first row says once what marking a document as testimony means. */
  explainsTestimony: boolean;
  /** Undefined until the list's kinds have loaded; a failed read is
   *  reported once and leaves the switches disabled. */
  sourceKind: SourceKind | undefined;
  sourceKindLoad: StatusLoad;
  sourceKindPending: boolean;
  onSourceKindChange: (sourceKind: SourceKind) => void;
  statusLoad: StatusLoad;
  listId: string;
  file: WorkspaceFile;
  starting: boolean;
  onVerify: (target: VerificationTarget) => void;
  /** Why the server refused this document's last paragraph range. */
  scopeRefusal: VerificationScopeRefusal | null;
  onRangeEdit: () => void;
  onOpenRun: (runId: string) => void;
};

type VerificationDisabledReasonOptions = {
  canVerify: boolean;
  statusLoad: StatusLoad;
  starting: boolean;
  t: (
    key:
      | "avt.documents.permissionRequired"
      | "common.loadFailed"
      | "common.loading"
      | "avt.documents.starting"
      | "common.verifying",
  ) => string;
};

const verificationDisabledReason = ({
  canVerify,
  statusLoad,
  starting,
  t,
}: VerificationDisabledReasonOptions) => {
  if (!canVerify) {
    return t("avt.documents.permissionRequired");
  }
  if (statusLoad === "failed") {
    return t("common.loadFailed");
  }
  if (statusLoad !== "loaded") {
    return t("common.loading");
  }
  if (starting) {
    return t("avt.documents.starting");
  }
  return t("common.verifying");
};

type TestimonyDisabledReasonOptions = {
  canVerify: boolean;
  sourceKindLoad: StatusLoad;
  sourceKindPending: boolean;
  t: (
    key:
      | "avt.documents.permissionRequired"
      | "common.loadFailed"
      | "common.loading"
      | "common.saving",
  ) => string;
};

const testimonyDisabledReason = ({
  canVerify,
  sourceKindLoad,
  sourceKindPending,
  t,
}: TestimonyDisabledReasonOptions) => {
  if (!canVerify) {
    return t("avt.documents.permissionRequired");
  }
  if (sourceKindPending) {
    return t("common.saving");
  }
  return sourceKindLoad === "failed"
    ? t("common.loadFailed")
    : t("common.loading");
};

const DocumentRow = ({
  latest,
  explainsTestimony,
  sourceKind,
  sourceKindLoad,
  sourceKindPending,
  onSourceKindChange,
  statusLoad,
  listId,
  file,
  starting,
  onVerify,
  scopeRefusal,
  onRangeEdit,
  onOpenRun,
}: DocumentRowProps) => {
  const t = useTranslations();
  const canVerify = usePermissions({ entity: ["update"] });
  // Every row's switch is called Testimony; the document's name says which.
  const nameId = useId();
  const [rangeOpen, setRangeOpen] = useState(false);
  const active = latest?.status === "queued" || latest?.status === "running";
  const verifyDisabled =
    !canVerify || statusLoad !== "loaded" || active || starting;
  const verifyDisabledReason = verificationDisabledReason({
    canVerify,
    statusLoad,
    starting,
    t,
  });
  const target = { entityId: file.entityId, fileFieldId: file.fieldId };

  return (
    <li className="flex flex-col gap-2 p-3 md:flex-row md:items-center">
      <div className="min-w-0 flex-1">
        <TruncatedText
          className="text-sm font-medium"
          dir="auto"
          id={nameId}
          render={<p />}
        >
          {file.name ?? file.fileName}
        </TruncatedText>
        {statusLoad === "loaded" && (
          <LatestRunSummary latest={latest} listId={listId} />
        )}
        {/* A refusal that arrives after the range field closed is said
            here; while the field is open, it says so beside the input. */}
        {scopeRefusal !== null && !rangeOpen && (
          <ScopeRefusalMessage refusal={scopeRefusal} />
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {/* Before the switch, so every row's switch lines up. */}
        {explainsTestimony && (
          <Button
            aria-label={t("avt.documents.testimonyAbout")}
            size="icon-xs"
            tooltip={t("avt.documents.testimonyLine")}
            variant="ghost"
          >
            <InfoIcon />
          </Button>
        )}
        <Label variant="choice">
          {/* The switch is not a labelable element, so the label's text
              does not name it on its own. */}
          <Switch
            aria-label={t("avt.documents.testimony")}
            checked={sourceKind === "testimony"}
            aria-describedby={nameId}
            disabled={
              !canVerify || sourceKind === undefined || sourceKindPending
            }
            disabledReason={testimonyDisabledReason({
              canVerify,
              sourceKindLoad,
              sourceKindPending,
              t,
            })}
            onCheckedChange={(checked) =>
              onSourceKindChange(checked ? "testimony" : "document")
            }
            size="sm"
          />
          {t("avt.documents.testimony")}
        </Label>
        {latest !== null && (
          <Button
            onClick={() => onOpenRun(latest.id)}
            size="sm"
            variant="ghost"
          >
            <FileCheckIcon />
            {t("common.open")}
          </Button>
        )}
        <div className="flex items-center gap-1">
          <Button
            disabled={verifyDisabled}
            disabledReason={verifyDisabledReason}
            loading={starting}
            onClick={() => onVerify(target)}
            size="sm"
            variant="outline"
          >
            <PlayIcon />
            {latest === null
              ? t("common.verify")
              : t("avt.documents.verifyAgain")}
          </Button>
          <ParagraphRangeStart
            disabled={verifyDisabled}
            disabledReason={verifyDisabledReason}
            onEdit={onRangeEdit}
            onOpenChange={setRangeOpen}
            onVerify={(paragraphs) => onVerify({ ...target, paragraphs })}
            open={rangeOpen}
            refusal={scopeRefusal}
            starting={starting}
          />
        </div>
      </div>
    </li>
  );
};

const LatestRunSummary = ({
  latest,
  listId,
}: {
  latest: VerificationRunSummary | null;
  listId: string;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  if (latest === null) {
    return (
      <p className="text-muted-foreground text-xs">
        {t("avt.documents.notVerified")}
      </p>
    );
  }
  const { claimCounts } = latest;
  return (
    <div className="text-muted-foreground mt-1 flex flex-wrap items-center gap-2 text-xs">
      <ReviewStatusBadge tone={RUN_STATUS_TONES[latest.status]}>
        {t(RUN_STATUS_LABEL_KEYS[latest.status])}
      </ReviewStatusBadge>
      <ScopeMark scope={latest.scope} />
      {latest.status === "completed" && (
        <span className="tabular-nums">
          {t("avt.documents.claimSummary", {
            contradicted: format.number(claimCounts.contradicted),
            tension: format.number(claimCounts.tension),
            conflicts: format.number(claimCounts.recordconflict),
          })}
        </span>
      )}
      {latest.listId !== listId && <span>{t("avt.documents.otherList")}</span>}
    </div>
  );
};
