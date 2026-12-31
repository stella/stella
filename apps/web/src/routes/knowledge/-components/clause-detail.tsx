import { useCallback, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { diffArrays } from "diff";
import { useTranslations } from "use-intl";

import { CLAUSE_DIRECTIVES_INVALID_CODE } from "@stll/api-contract";
import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { pushEach } from "@stll/collections";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DisclosureChevron } from "@stll/ui/disclosure-chevron";
import { useExternalSyncEffect, useKeyedState } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  PencilIcon,
  PlusIcon,
  RotateCcwIcon,
  Trash2Icon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { ReorderHandle, ReorderList } from "@stll/ui/reorder-handle";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { EditConflict } from "@/components/edit-conflict";
import { InlineEdit } from "@/components/inline-edit";
import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { languagePickerLabel } from "@/i18n/language-picker-options.logic";
import { useMessageLocale } from "@/i18n/message-locale";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, deletedOrGone, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown, userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { clauseDetailOptions } from "@/lib/knowledge/queries";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  bodyKey,
  type ClauseEditorReviewStatus,
} from "@/routes/knowledge/-components/clause-ai-tracked-changes";
import { ClauseBody } from "@/routes/knowledge/-components/clause-body";
import { diffClauseBodies } from "@/routes/knowledge/-components/clause-diff";
import type { ParagraphDiff } from "@/routes/knowledge/-components/clause-diff";
import { ClauseDiffView } from "@/routes/knowledge/-components/clause-diff-view";
import type { ClauseRewrite } from "@/routes/knowledge/-components/clause-editor";
import { ClauseEditor } from "@/routes/knowledge/-components/clause-editor";
import { ClauseLanguageField } from "@/routes/knowledge/-components/clause-language-field";
import {
  FieldSaveConflict,
  UnsavedFieldText,
} from "@/routes/knowledge/-components/field-save-conflict";
import type { ClauseBodyWrite } from "@/routes/knowledge/-components/use-clause-body-save";
import { useClauseBodySave } from "@/routes/knowledge/-components/use-clause-body-save";
import {
  clauseFieldsScopeId,
  type ClauseRevision,
  type ClauseVersion,
  createClauseVersion,
  useUpdateClause,
} from "@/routes/knowledge/-components/use-clause-mutations";
import { useSubmittedValue } from "@/routes/knowledge/-components/use-submitted-value";
import {
  useTextFieldSave,
  useTimedTextFieldSave,
} from "@/routes/knowledge/-components/use-text-field-save";
import { useClauseNavStore } from "@/stores/knowledge/clause-nav-store";

// ── Types ────────────────────────────────────────────

// Match complete paragraphs so inserting a line does not flag the entire
// remainder of the clause. A replacement has a removed and an added part.
const otherClauseText = (
  mine: ClauseParagraph[],
  saved: ClauseParagraph[],
  removed: string,
  empty: string,
) => {
  const keys = (body: ClauseParagraph[]) => body.map((p) => bodyKey([p]));
  const parts = diffArrays(keys(mine), keys(saved));
  const changed: string[] = [];
  let offset = 0;
  for (const [index, part] of parts.entries()) {
    if (part.removed) {
      const replacement = parts[index + 1];
      const missing =
        part.value.length - (replacement?.added ? replacement.value.length : 0);
      if (missing > 0) {
        changed.push(removed);
      }
      continue;
    }
    if (part.added) {
      pushEach(
        changed,
        saved
          .slice(offset, offset + part.value.length)
          .map((p) => p.text.trim() || empty),
      );
    }
    offset += part.value.length;
  }
  return changed.join("\n");
};

/** Narrows JSONB `unknown` to ClauseParagraph[].
 *  Validates the first element only (sample check);
 *  sufficient for trusted API data. */
const isClauseParagraphs = (value: unknown): value is ClauseParagraph[] => {
  if (!Array.isArray(value)) {
    return false;
  }
  if (value.length === 0) {
    return true;
  }
  const first: unknown = value[0];
  return (
    typeof first === "object" &&
    first !== null &&
    "text" in first &&
    typeof first.text === "string"
  );
};

type VariantItem = {
  id: string;
  label: string;
  body: unknown;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
};

type VersionItem = {
  id: string;
  version: number;
  createdAt: string;
};

type ClauseDetail = {
  id: string;
  title: string;
  categoryId: string | null;
  description: string | null;
  usageNotes: string | null;
  language: string | null;
  body: ClauseParagraph[];
  currentVersion: number;
  createdAt: string;
  updatedAt: string;
  variants: VariantItem[];
  versions: VersionItem[];
};

type CategoryOption = {
  id: string;
  name: string;
};

type ClauseDetailViewProps = {
  organizationId: string;
  clauseId: string;
  categories: CategoryOption[];
  onBack: () => void;
  onDeleted: () => void;
};

const isNotFound = (error: unknown): boolean =>
  APIError.is(error) && error.status === 404;

// ── Main Component ───────────────────────────────────

export const ClauseDetailView = ({
  organizationId,
  clauseId,
  categories,
  onBack,
  onDeleted,
}: ClauseDetailViewProps) => {
  const t = useTranslations();
  const canEditClause = usePermissions({ clause: ["update"] });
  const canDeleteClause = usePermissions({ clause: ["delete"] });
  const detailQuery = useQuery(clauseDetailOptions(organizationId, clauseId));

  const detail = detailQuery.data;

  const retry = (
    <Button
      onClick={() => detached(detailQuery.refetch(), "clause-detail.retry")}
      size="sm"
      variant="ghost"
    >
      {t("common.retry")}
    </Button>
  );
  let body: ReactNode;
  if (detailQuery.isPending) {
    body = (
      <div className="flex flex-1 items-center justify-center p-8">
        <p className="text-muted-foreground text-sm">{t("clauses.loading")}</p>
      </div>
    );
  } else if (detailQuery.isError && isNotFound(detailQuery.error)) {
    // Deleted elsewhere (another tab, a chat, the CLI) or a stale link: only
    // the way back, never the editor of what it held before.
    body = (
      <div
        className="flex flex-1 flex-col items-center justify-center gap-2 p-8"
        role="status"
      >
        <p className="text-muted-foreground text-sm">{t("clauses.notFound")}</p>
        <Button onClick={onBack} variant="ghost">
          {t("common.close")}
        </Button>
      </div>
    );
  } else if (detail === undefined) {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8">
        <p className="text-muted-foreground text-sm">
          {t("clauses.loadFailed")}
        </p>
        {retry}
      </div>
    );
  } else {
    body = (
      <>
        {/* A refresh that failed for another reason keeps the clause open,
            with the retry above it. */}
        {detailQuery.isError && (
          <div className="flex items-center justify-center gap-2 px-6 pt-4">
            <p className="text-muted-foreground text-sm">
              {t("clauses.loadFailed")}
            </p>
            {retry}
          </div>
        )}
        <DetailContent
          canDelete={canDeleteClause}
          canEdit={canEditClause}
          categories={categories}
          clauseId={clauseId}
          detail={detail}
          refreshFailed={detailQuery.isError}
          organizationId={organizationId}
          key={clauseId}
          onBack={onBack}
          onDeleted={onDeleted}
        />
      </>
    );
  }

  return (
    // Scroll on the full-width pane so the scrollbar tracks the right edge
    // (next to the inspector rail), not the centered max-w content column.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">{body}</div>
  );
};

// ── Detail Content ───────────────────────────────────

export type ClauseHead = ClauseRevision & {
  currentVersion: number;
};

const postClauseBody = async (
  clauseId: string,
  write: ClauseBodyWrite,
): Promise<ClauseHead> => {
  const saved = unwrapApiResponse(
    await invokeCapability("clauses.update", async (request) =>
      api.clauses({ clauseId }).post(write, request),
    ),
  );
  return { ...saved, body: write.body };
};

const restoreClauseVersion = async (
  clauseId: string,
  { versionId, expectedBody }: ClauseVersionRestore,
): Promise<ClauseHead> =>
  unwrapApiResponse(
    await invokeCapability("clauses.versions.restore", async (request) =>
      api
        .clauses({ clauseId })
        .versions({ versionId })
        .restore.post({ expectedBody }, request),
    ),
  );

type ClauseVersionRestore = {
  versionId: string;
  expectedBody: ClauseParagraph[];
};

export type ClauseDetailTransport = {
  save: (write: ClauseBodyWrite) => Promise<ClauseHead>;
  read: () => Promise<ClauseRevision>;
  restore: (
    versionId: string,
    expectedBody: ClauseParagraph[],
  ) => Promise<ClauseHead>;
  promote: (
    body: ClauseParagraph[],
    expectedBody: ClauseParagraph[],
  ) => Promise<ClauseHead>;
  rewrite?: ClauseRewrite | undefined;
};

const useFieldRevision = (
  organizationId: string,
  { id, updatedAt }: ClauseDetail,
) => {
  const queryClient = useQueryClient();
  const { queryKey } = clauseDetailOptions(organizationId, id);
  return {
    updatedAt,
    refresh: async () => {
      await queryClient.invalidateQueries({ queryKey, exact: true });
      return queryClient.getQueryState(queryKey);
    },
  };
};

export const DetailContent = ({
  refreshFailed = false,
  detail,
  organizationId,
  transport,
  clauseId,
  categories,
  canEdit,
  canDelete,
  onBack,
  onDeleted,
}: {
  refreshFailed?: boolean;
  detail: ClauseDetail;
  organizationId: string;
  transport?: ClauseDetailTransport;
  clauseId: string;
  categories: CategoryOption[];
  canEdit: boolean;
  canDelete: boolean;
  onBack: () => void;
  onDeleted: () => void;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const options = clauseDetailOptions(organizationId, clauseId);
  const fieldRevision = useFieldRevision(organizationId, detail);
  const [directiveRefusal, setDirectiveRefusal] = useState(false);
  // Field and text saves share the revision adopted by the editor.
  const [version] = useState(() =>
    createClauseVersion({ body: detail.body, updatedAt: detail.updatedAt }),
  );
  const cacheHead = async (head: ClauseHead) => {
    setDirectiveRefusal(false);
    const detailFilter = { queryKey: options.queryKey, exact: true };
    const interrupted = queryClient.isFetching(detailFilter) > 0;
    await queryClient.cancelQueries(detailFilter);
    queryClient.setQueryData(options.queryKey, (previous) =>
      previous ? { ...previous, ...head } : previous,
    );
    // A concurrent variant save may still be waiting for this read. The body
    // reply contains no variant revisions, so resume an interrupted refresh.
    if (interrupted) {
      detached(
        queryClient.refetchQueries(
          { ...detailFilter, type: "active" },
          { cancelRefetch: false },
        ),
        "clause-detail.resume-refresh",
      );
    }
  };
  // Each write puts the answered head in place before its readers refresh, so
  // the editor never sees the text from before the save again.
  const saveBody = resourceMutation({
    mutation: "saveClauseBody",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (write: ClauseBodyWrite) => {
      const head = transport
        ? await transport.save(write)
        : await postClauseBody(clauseId, write);
      await cacheHead(head);
      return head;
    },
  });
  const publishBody = resourceMutation({
    mutation: "publishClauseVersion",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (write: ClauseBodyWrite) => {
      const head = transport
        ? await transport.save(write)
        : await postClauseBody(clauseId, write);
      await cacheHead(head);
      return head;
    },
  });
  const promoteVariant = useMutation({
    mutationFn: resourceMutation({
      mutation: "publishClauseVersion",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (write: ClauseBodyWrite) => {
        const head = transport
          ? await transport.promote(write.body, write.expectedBody)
          : await postClauseBody(clauseId, {
              ...write,
              snapshotVersion: true,
            });
        await cacheHead(head);
        return head;
      },
    }),
  });
  const restoreVersion = useMutation({
    mutationFn: resourceMutation({
      mutation: "restoreClauseVersion",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (restore: ClauseVersionRestore) => {
        const head = transport
          ? await transport.restore(restore.versionId, restore.expectedBody)
          : await restoreClauseVersion(clauseId, restore);
        await cacheHead(head);
        return head;
      },
    }),
  });
  const reportBodyError = (error: unknown) => {
    if (APIError.is(error) && error.code === CLAUSE_DIRECTIVES_INVALID_CODE) {
      setDirectiveRefusal(true);
      return;
    }
    getAnalytics().captureError(error, {
      fingerprintKey: "DetailContent.reportBodyError:failure",
      scope: {
        type: "handler",
        handlerId: "DetailContent.reportBodyError:failure",
      },
    });
    notifyUserError(error, t("clauses.saveFailed"), {
      description: userErrorFromThrown(error, t("common.unexpectedError")),
    });
  };
  const bodySave = useClauseBodySave({
    clauseId,
    initialHead: detail,
    version,
    persist: async (write) =>
      write.snapshotVersion === true
        ? await publishBody(write)
        : await saveBody(write),
    readHead: async () => {
      if (!transport) {
        const detailAfterConflict = unwrapApiResponse(
          await api.clauses({ clauseId }).get(),
        );
        queryClient.setQueryData(options.queryKey, detailAfterConflict);
        return detailAfterConflict;
      }
      const head = await transport.read();
      queryClient.setQueryData(options.queryKey, (previous) =>
        previous ? { ...previous, ...head } : previous,
      );
      return head;
    },
    onError: reportBodyError,
  });
  const reviewStatus = bodySave.reviewStatus;
  const bodyActionAllowed = () => {
    if (reviewStatus === "resolved") {
      return true;
    }
    stellaToast.add({
      type: "info",
      title: t("clauses.reviewBeforeBodyAction"),
    });
    return false;
  };

  const promoteBody = async (body: ClauseParagraph[]) => {
    if (!bodyActionAllowed()) {
      return false;
    }
    return bodySave.sequenceHead(
      async ({ body: expectedBody, updatedAt: expectedUpdatedAt }) =>
        await promoteVariant.mutateAsync({
          body,
          expectedBody,
          expectedUpdatedAt,
        }),
      "promotion",
    );
  };

  const restoreBody = async (versionId: string) => {
    if (!bodyActionAllowed()) {
      return false;
    }
    return bodySave.sequenceHead(
      async ({ body: expectedBody }) =>
        await restoreVersion.mutateAsync({ versionId, expectedBody }),
    );
  };

  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <ClauseHeader
        revision={fieldRevision}
        version={version}
        canDelete={canDelete}
        canEdit={canEdit}
        categories={categories}
        clauseId={clauseId}
        detail={detail}
        dirtySinceVersion={bodySave.dirty}
        reviewStatus={reviewStatus}
        onBack={onBack}
        onDeleted={onDeleted}
        onSaveVersion={bodySave.snapshot}
        onFlushBody={bodySave.flush}
      />

      {bodySave.conflict.status === "choice" && (
        <EditConflict
          key={bodySave.conflict.head.updatedAt}
          title={t("clauses.saveConflictTitle")}
          text={
            otherClauseText(
              bodySave.body,
              bodySave.conflict.head.body,
              t("clauses.paragraphRemoved"),
              t("common.empty"),
            ) || t("clauses.noChanges")
          }

          canKeep={canEdit}
          busy={bodySave.conflict.busy === true}
          onKeep={() => {
            if (!canEdit) {
              return;
            }
            detached(bodySave.keepMine(), "clause-detail.keep-mine");
          }}
          onTake={bodySave.takeTheirs}
        />
      )}

      <Tabs className="mt-3" defaultValue="body">
        <ClauseTabs />
        <TabsPanel keepMounted value="body">
          <ClauseBodyEditor
            canEdit={canEdit}
            detail={detail}
            bodySave={bodySave}
            rewrite={transport?.rewrite}
          />
          {directiveRefusal && (
            <p role="alert" className="text-destructive mt-2 text-sm">
              {t("clauses.directivesInvalid")}
            </p>
          )}
          <ClauseUsageNotesField
            revision={fieldRevision}
            version={version}
            canEdit={canEdit}
            clauseId={clauseId}
            value={detail.usageNotes}
          />
        </TabsPanel>

        <TabsPanel value="variants">
          <VariantsTab
            refreshFailed={refreshFailed}
            canEdit={canEdit}
            canDelete={canDelete}
            clauseId={clauseId}
            onPromote={promoteBody}
            variants={detail.variants}
          />
        </TabsPanel>

        <TabsPanel value="history">
          <HistoryTab
            clauseId={clauseId}
            currentBody={bodySave.body}
            onRestore={restoreBody}
            versions={detail.versions}
          />
        </TabsPanel>
      </Tabs>
    </div>
  );
};

// \u2500\u2500 Header (inline title, category, delete) \u2500\u2500\u2500\u2500

type ClauseLeaveState = "closed" | "confirm" | "failed" | "review";
const ClauseLeaveDialog = ({
  leaveDialog,
  savingVersion,
  reviewStatus,
  onClose,
  onBack,
  leaveWithoutVersion,
  saveVersionAndLeave,
}: {
  leaveDialog: ClauseLeaveState;
  savingVersion: boolean;
  reviewStatus: ClauseEditorReviewStatus;
  onClose: () => void;
  onBack: () => void;
  leaveWithoutVersion: () => Promise<void>;
  saveVersionAndLeave: () => Promise<void>;
}) => {
  const t = useTranslations();
  const descriptions = {
    closed: t("clauses.unsavedVersionLeaveConfirm"),
    confirm: t("clauses.unsavedVersionLeaveConfirm"),
    failed: t("clauses.saveFailedLeaveDescription"),
    review: t("clauses.reviewBeforeLeaving"),
  } satisfies Record<ClauseLeaveState, string>;
  const description = descriptions[leaveDialog];
  return (
    <AlertDialog
      open={leaveDialog !== "closed"}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("common.confirmAction")}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose render={<Button variant="outline" />}>
                {t("common.goBackToEditing")}
              </AlertDialogClose>
            }
            others={[
              leaveDialog !== "review" && (
                <Button
                  key="leave"
                  onClick={() => {
                    detached(
                      leaveWithoutVersion(),
                      "clause-detail.leave-without-version",
                    );
                  }}
                  variant="outline"
                  disabled={savingVersion}
                  disabledReason={t("common.saving")}
                >
                  {t("clauses.leaveWithoutVersion")}
                </Button>
              ),
            ]}
            destructive={
              (leaveDialog === "failed" || leaveDialog === "review") && (
                <Button onClick={onBack} variant="destructive">
                  {t("clauses.leaveAndDiscard")}
                </Button>
              )
            }
            main={
              <Button
                disabled={savingVersion || reviewStatus !== "resolved"}
                disabledReason={
                  savingVersion ? t("common.saving") : t("common.finishReview")
                }
                onClick={() => {
                  detached(
                    saveVersionAndLeave(),
                    "clause-detail.save-version-and-leave",
                  );
                }}
              >
                {t("clauses.saveVersionAndLeave")}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

// The clause title opens its rename in place for an editor; a reader sees the
// title as plain text rather than a dimmed, disabled control.
const ClauseTitleText = ({
  canEdit,
  onEdit,
  title,
}: {
  canEdit: boolean;
  onEdit: () => void;
  title: string;
}) => {
  const text = (
    <TruncatedText className="text-2xl font-medium whitespace-pre">
      {title}
    </TruncatedText>
  );
  if (!canEdit) {
    return (
      <span className="flex min-w-0 flex-1" dir="auto">
        {text}
      </span>
    );
  }
  return (
    <Button
      className="inline-flex max-w-full min-w-0 items-center"
      dir="auto"
      onClick={onEdit}
      variant="plain"
    >
      {text}
      <PencilIcon className="text-muted-foreground ms-1 size-3.5" />
    </Button>
  );
};

const ClauseTabs = () => {
  const t = useTranslations();
  return (
    <div className="border-b">
      <TabsList variant="flush">
        <TabsTab value="body">{t("clauses.body")}</TabsTab>
        <TabsTab value="variants">{t("clauses.variants")}</TabsTab>
        <TabsTab value="history">{t("common.history")}</TabsTab>
      </TabsList>
    </div>
  );
};
const useClauseDetails = ({
  revision,
  version,
  detail,
  clauseId,
  canEdit,
}: {
  version: ClauseVersion;
  revision: ReturnType<typeof useFieldRevision>;
  detail: ClauseDetail;
  clauseId: string;
  canEdit: boolean;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const locale = useMessageLocale();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const updateClause = useUpdateClause(clauseId, version);
  const shownLanguage = useSubmittedValue(detail.language, {
    scopeId: clauseFieldsScopeId(clauseId),
    field: "language",
  });
  // The clause language autosaves on pick; clearing it saves `null`.
  const saveLanguage = async (language: string | null) => {
    const saved = await Result.tryPromise(
      async () => await updateClause.mutateAsync({ language }),
    );
    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("clauses.saveFailed"), {
        description: userErrorFromThrown(
          saved.error,
          t("common.unexpectedError"),
        ),
      });
    }
  };
  return {
    detailsOpen,
    summary: (
      <div className="text-muted-foreground mt-2 flex flex-wrap items-baseline gap-1 text-xs">
        {t("common.versionLabel", {
          version: format.number(detail.currentVersion),
        })}
        {shownLanguage && <> · {languagePickerLabel(shownLanguage, locale)}</>}
        {" · "}
        <Button
          aria-expanded={detailsOpen}
          variant="muted"
          size="inline"
          onClick={() => setDetailsOpen(!detailsOpen)}
        >
          {t("common.details")}
          <DisclosureChevron className="size-3.5" open={detailsOpen} />
        </Button>
      </div>
    ),
    details: (
      <>
        <div className="mt-3 grid gap-3">
          <ClauseInlineTextField
            revision={revision}
            version={version}
            canEdit={canEdit}
            clauseId={clauseId}
            field="description"
            label={t("common.description")}
            placeholder={t("clauses.descriptionPlaceholder")}
            value={detail.description}
          />
          <ClauseLanguageField
            canEdit={canEdit}
            onSave={(language) => {
              detached(saveLanguage(language), "clause-detail.save");
            }}
            value={shownLanguage}
          />
        </div>
        <p className="text-muted-foreground text-xs">
          {format.dateTime(new Date(detail.createdAt), {
            dateStyle: "medium",
          })}
        </p>
      </>
    ),
  };
};
const ClauseHeader = ({
  revision,
  version,
  detail,
  clauseId,
  categories,
  canEdit,
  canDelete,
  dirtySinceVersion,
  reviewStatus,
  onBack,
  onDeleted,
  onSaveVersion,
  onFlushBody,
}: {
  version: ClauseVersion;
  revision: ReturnType<typeof useFieldRevision>;
  detail: ClauseDetail;
  clauseId: string;
  categories: CategoryOption[];
  canEdit: boolean;
  canDelete: boolean;
  dirtySinceVersion: boolean;
  reviewStatus: ClauseEditorReviewStatus;
  onBack: () => void;
  onDeleted: () => void;
  onSaveVersion: () => Promise<boolean>;
  onFlushBody: () => Promise<boolean>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const updateClause = useUpdateClause(clauseId, version);
  const { summary, details, detailsOpen } = useClauseDetails({
    revision,
    version,
    detail,
    clauseId,
    canEdit,
  });
  const [editingTitle, setEditingTitle] = useState(false);
  const scopeId = clauseFieldsScopeId(clauseId);
  const title =
    useSubmittedValue(detail.title, { scopeId, field: "title" }) ??
    detail.title;
  const category = useSubmittedValue(detail.categoryId, {
    scopeId,
    field: "categoryId",
  });
  const [titleDraft, setTitleDraft] = useState(detail.title);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [leaveDialog, setLeaveDialog] = useState<ClauseLeaveState>("closed");
  const [savingVersion, setSavingVersion] = useState(false);
  const setNavOpen = useClauseNavStore((s) => s.setOpen);
  const setNavName = useClauseNavStore((s) => s.setName);
  const clearNav = useClauseNavStore((s) => s.clear);

  const saveVersion = async () => {
    if (reviewStatus !== "resolved") {
      return false;
    }
    setSavingVersion(true);
    const clean = await onSaveVersion();
    setSavingVersion(false);
    return clean;
  };

  const saveVersionAndLeave = async () => {
    const ok = await saveVersion();
    if (ok) {
      onBack();
      return;
    }
    setLeaveDialog("failed");
  };

  // Offer a version snapshot for edits made since the last publication.
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const handleBack = useCallback(() => {
    if (reviewStatus !== "resolved") {
      setLeaveDialog("review");
      return;
    }
    if (dirtySinceVersion) {
      setLeaveDialog("confirm");
      return;
    }
    onBack();
  }, [dirtySinceVersion, reviewStatus, onBack]);

  const leaveWithoutVersion = async () => {
    if (reviewStatus === "pending") {
      setLeaveDialog("review");
      return;
    }
    if (await onFlushBody()) {
      onBack();
      return;
    }
    setLeaveDialog("failed");
  };

  // Publish the open clause to the breadcrumb (Knowledge › Vzorová ustanovení ›
  // Name) and wire its list crumb back through the same unsaved-version guard
  // the in-page back affordance used; clear on leave.
  useExternalSyncEffect(() => {
    setNavOpen({ id: clauseId, name: detail.title, exit: handleBack });
    return () => clearNav();
  }, [clauseId, detail.title, handleBack, setNavOpen, clearNav]);

  const saveTitle = async () => {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (trimmed === "" || trimmed === title) {
      return;
    }

    const saved = await Result.tryPromise(
      async () => await updateClause.mutateAsync({ title: trimmed }),
    );
    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("clauses.saveFailed"), {
        description: userErrorFromThrown(
          saved.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    // Reflect the rename in the breadcrumb instantly, ahead of the refetch.
    setNavName(clauseId, trimmed);
  };

  const saveCategory = async (value: string) => {
    const saved = await Result.tryPromise(
      async () =>
        await updateClause.mutateAsync({
          categoryId: value === "" ? null : toSafeId<"clauseCategory">(value),
        }),
    );
    if (saved.isErr()) {
      notifyUserError(saved.error.cause, t("clauses.saveFailed"), {
        description: userErrorFromThrown(
          saved.error,
          t("common.unexpectedError"),
        ),
      });
    }
  };

  const deleteClause = useMutation({
    mutationFn: resourceMutation({
      mutation: "deleteClause",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () =>
        await deletedOrGone("clause_not_found", async () =>
          unwrapApiResponse(
            await invokeCapability("clauses.delete", async (request) =>
              api.clauses({ clauseId }).delete(undefined, request),
            ),
          ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        type: "success",
        title: t("clauses.clauseDeleted"),
      });
      setDeleteOpen(false);
      onDeleted();
    },
    onError: (error) => {
      notifyUserError(error, t("clauses.deleteFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  const resolveClauseVersionSaveDisabledReason = () => {
    if (savingVersion) {
      return t("common.saving");
    }
    if (reviewStatus !== "resolved") {
      return t("common.finishReview");
    }
    return t("common.noChangesToSave");
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="min-w-0 basis-full sm:flex-1">
        {editingTitle && canEdit ? (
          <InlineEdit
            inputAriaLabel={t("common.name")}
            className="min-w-0 flex-1 text-lg font-semibold"
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onCancel={() => setEditingTitle(false)}
            onChange={setTitleDraft}
            onCommit={() => {
              detached(saveTitle(), "clause-detail.save-title");
            }}
            value={titleDraft}
          />
        ) : (
          <ClauseTitleText
            canEdit={canEdit}
            onEdit={() => {
              setTitleDraft(title);
              setEditingTitle(true);
            }}
            title={title}
          />
        )}
        {summary}
      </div>
      <div hidden={!detailsOpen} className="order-last basis-full space-y-3">
        {details}
        {canEdit && (
          <Select
            disabled={!canEdit}
            onValueChange={(val) => {
              detached(saveCategory(val ?? ""), "clause-detail.save-category");
            }}
            value={category ?? ""}
          >
            <SelectTrigger
              aria-label={t("common.category")}
              className="h-8 w-40 min-w-32 flex-1 sm:flex-none"
            >
              <SelectValue placeholder={t("common.uncategorized")} />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">{t("common.uncategorized")}</SelectItem>
              {categories.map((cat) => (
                <SelectItem dir="auto" key={cat.id} value={cat.id}>
                  {cat.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </div>
      <div className="ms-auto flex items-center gap-2">
        {canEdit && (
          <Button
            disabled={
              !dirtySinceVersion || savingVersion || reviewStatus !== "resolved"
            }
            disabledReason={resolveClauseVersionSaveDisabledReason()}
            onClick={() => {
              detached(saveVersion(), "clause-detail.save-version");
            }}
            size="sm"
          >
            {t("clauses.saveAsVersion")}
          </Button>
        )}

        {canDelete && (
          <AlertDialog onOpenChange={setDeleteOpen} open={deleteOpen}>
            <Button
              aria-label={t("clauses.deleteClause")}
              className="order-first"
              onClick={() => setDeleteOpen(true)}
              size="icon-sm"
              variant="ghost"
            >
              <Trash2Icon />
            </Button>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("clauses.deleteClause")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("clauses.confirmDeleteClause")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <DecisionBar
                  footer
                  cancel={
                    <AlertDialogClose render={<Button variant="outline" />}>
                      {t("common.cancel")}
                    </AlertDialogClose>
                  }
                  main={
                    <Button
                      disabled={deleteClause.isPending}
                      disabledReason={t("common.deleting")}
                      onClick={() => {
                        deleteClause.mutate();
                      }}
                      variant="destructive"
                    >
                      {t("common.delete")}
                    </Button>
                  }
                />
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        )}
      </div>
      <ClauseLeaveDialog
        leaveDialog={leaveDialog}
        savingVersion={savingVersion}
        reviewStatus={reviewStatus}
        onClose={() => setLeaveDialog("closed")}
        onBack={onBack}
        leaveWithoutVersion={leaveWithoutVersion}
        saveVersionAndLeave={saveVersionAndLeave}
      />
    </div>
  );
};

// \u2500\u2500 Inline editable body (WYSIWYG, autosave) \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500

const ClauseBodyEditor = ({
  detail,
  canEdit,
  bodySave,
  rewrite,
}: {
  detail: ClauseDetail;
  canEdit: boolean;
  bodySave: ReturnType<typeof useClauseBodySave>;
  rewrite?: ClauseRewrite | undefined;
}) => {
  if (!canEdit) {
    return (
      <div className="mt-4 rounded-lg border p-4">
        <ClauseBody paragraphs={bodySave.body} />
      </div>
    );
  }

  return (
    <div className="mt-4">
      <ClauseEditor
        content={bodySave.body}
        onBlur={() => {
          detached(bodySave.flush(), "clause-detail.save-body");
        }}
        onChange={bodySave.change}
        onReviewResolved={bodySave.resolveReview}
        onReviewStatusChange={bodySave.onReviewStatusChange}
        rewrite={rewrite}
        title={detail.title}
        usageNotes={detail.usageNotes ?? undefined}
      />
    </div>
  );
};

// ── Inline metadata fields (autosave) ────────────────

/** Short single-line metadata field (description).
 *  Commits the trimmed value on blur, sending `null` when empty,
 *  mirroring the modal's `field.trim() || null` shape. */
const ClauseInlineTextField = ({
  version,
  revision,
  field,
  value,
  label,
  placeholder,
  clauseId,
  canEdit,
}: {
  version: ClauseVersion;
  revision: ReturnType<typeof useFieldRevision>;
  field: "description";
  value: string | null;
  label: string;
  placeholder: string;
  clauseId: string;
  canEdit: boolean;
}) => {
  const t = useTranslations();
  const updateClause = useUpdateClause(clauseId, version);
  const draft = useTextFieldSave({
    ...revision,
    permissions: { clause: ["update"] },
    value,
    field,
    scopeId: clauseFieldsScopeId(clauseId),
    persist: async (next, expected) =>
      await updateClause.mutateAsync({ [field]: next }, expected),
    failureTitle: t("clauses.saveFailed"),
  });

  if (!canEdit) {
    if (!value && draft.unsaved === null) {
      return null;
    }
    return (
      <div className="grid gap-1">
        <span className="text-muted-foreground text-xs font-medium">
          {label}
        </span>
        {value && <p className="text-muted-foreground text-sm">{value}</p>}
        <UnsavedFieldText text={draft.unsaved} />
      </div>
    );
  }

  return (
    <div className="grid gap-1.5">
      <Label htmlFor={`clause-${field}`}>{label}</Label>
      <FieldSaveConflict
        choice={draft.choice}
        title={t("clauses.saveConflictTitle")}
      />
      <Input
        id={`clause-${field}`}
        onBlur={() => {
          draft.save(draft.text);
        }}
        onChange={(e) => draft.change(e.target.value)}
        placeholder={placeholder}
        value={draft.text}
      />
    </div>
  );
};

/** Multi-line usage notes field. Autosaves on a debounce while
 *  typing and flushes on blur, matching the body editor's pattern. */
const ClauseUsageNotesField = ({
  version,
  revision,
  value,
  clauseId,
  canEdit,
}: {
  version: ClauseVersion;
  revision: ReturnType<typeof useFieldRevision>;
  value: string | null;
  clauseId: string;
  canEdit: boolean;
}) => {
  const t = useTranslations();
  const updateClause = useUpdateClause(clauseId, version);
  const draft = useTimedTextFieldSave({
    ...revision,
    permissions: { clause: ["update"] },
    value,
    field: "usageNotes",
    scopeId: clauseFieldsScopeId(clauseId),
    persist: async (usageNotes, expected) =>
      await updateClause.mutateAsync({ usageNotes }, expected),
    failureTitle: t("clauses.saveFailed"),
  });

  const [notesOpen, setNotesOpen] = useState(draft.unsaved !== null);
  if (!canEdit && !value && draft.unsaved === null) {
    return null;
  }
  const content = canEdit ? (
    <div className="mt-3 grid gap-1.5">
      <Label className="sr-only" htmlFor="clause-usage-notes">
        {t("clauses.usageNotes")}
      </Label>
      <FieldSaveConflict
        choice={draft.choice}
        title={t("clauses.saveConflictTitle")}
      />
      <Textarea
        className="min-h-[60px]"
        id="clause-usage-notes"
        onBlur={draft.save}
        onChange={(e) => draft.change(e.target.value)}
        placeholder={t("clauses.usageNotesPlaceholder")}
        value={draft.text}
      />
    </div>
  ) : (
    <div className="mt-3 grid gap-1">
      {value && <p className="text-muted-foreground mt-1 text-sm">{value}</p>}
      <UnsavedFieldText text={draft.unsaved} />
    </div>
  );
  return (
    <div className="mt-6 border-t pt-3">
      <Button
        aria-expanded={notesOpen}
        size="inline"
        variant="muted"
        onClick={() => setNotesOpen(!notesOpen)}
      >
        <DisclosureChevron className="size-3.5" open={notesOpen} />
        {t("clauses.usageNotes")}
      </Button>
      <div hidden={!notesOpen}>{content}</div>
    </div>
  );
};

// ── Variants Tab ─────────────────────────────────────

const VariantsTab = ({
  refreshFailed,
  canEdit,
  canDelete,
  clauseId,
  variants,
  onPromote,
}: {
  clauseId: string;
  refreshFailed: boolean;
  variants: VariantItem[];
  canEdit: boolean;
  canDelete: boolean;
  onPromote: (body: ClauseParagraph[]) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const canCreate = usePermissions({ clause: ["create"] });
  const [addOpen, setAddOpen] = useState(false);
  const storeMove = resourceMutation({
    mutation: "moveClauseVariant",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      variant,
      place,
    }: {
      variant: VariantItem;
      place: number;
    }) => {
      const saved = unwrapApiResponse(
        await invokeCapability("clauses.variants.update", async (request) =>
          api
            .clauses({ clauseId })
            .variants({ variantId: variant.id })
            .post(
              { sortOrder: place, expectedUpdatedAt: variant.updatedAt },
              request,
            ),
        ),
      );
      return {
        itemId: variant.id,
        place,
        previous: variant.updatedAt,
        updatedAt: saved.updatedAt,
      };
    },
  });
  const moveVariant = useMutation({
    mutationFn: storeMove,
    onError: (error) => {
      notifyUserError(error, t("clauses.saveFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  // The write resolves before the detail refresh. Only announce the rank
  // once it is on screen, and discard a superseded move.
  const savedMove = moveVariant.data;
  const moved =
    savedMove && variants.find((item) => item.id === savedMove.itemId);
  // Sample the position once per saved revision. A different row being
  // removed or inserted later cannot announce this same move a second time.
  const [confirmedMove] = useKeyedState(
    savedMove ? [moved?.updatedAt, savedMove] : null,
    () =>
      savedMove &&
      moved?.updatedAt === savedMove.updatedAt &&
      variants[savedMove.place]?.id === savedMove.itemId
        ? savedMove
        : null,
  );
  const awaitingRefresh =
    savedMove && moved?.updatedAt === savedMove.previous && !confirmedMove;
  const moveDisabled =
    moveVariant.isPending || awaitingRefresh || refreshFailed;

  return (
    <div className="mt-4">
      {canCreate && (
        <div className="flex justify-end">
          <Button onClick={() => setAddOpen(true)} size="sm" variant="ghost">
            <PlusIcon />
            {t("clauses.addVariant")}
          </Button>
        </div>
      )}

      {variants.length > 0 && (
        <ReorderList
          itemIds={variants.map(({ id }) => id)}
          confirmedMove={confirmedMove}
          disabled={moveDisabled}
          disabledReason={
            refreshFailed ? t("clauses.loadFailed") : t("common.saving")
          }
          moveUpLabel={t("common.moveUp")}
          moveDownLabel={t("common.moveDown")}
          onMove={(from, to) => {
            const variant = variants[from];
            if (canEdit && variant && !moveDisabled) {
              moveVariant.mutate({
                variant,
                place: to,
              });
            }
          }}
        >
          <ul className="divide-y border-b">
            {variants.map((variant, index) => (
              <VariantRow
                canEdit={canEdit}
                canDelete={canDelete}
                clauseId={clauseId}
                count={variants.length}
                index={index}
                key={variant.id}
                onPromote={onPromote}
                variant={variant}
              />
            ))}
          </ul>
        </ReorderList>
      )}

      {canCreate && (
        <VariantFormDialog
          clauseId={clauseId}
          onOpenChange={setAddOpen}
          open={addOpen}
        />
      )}
    </div>
  );
};

/** Reverse of the create form's split: join paragraph text back into
 *  the plain-text textarea representation. */
const variantBodyToText = (body: unknown): string => {
  const paragraphs = isClauseParagraphs(body) ? body : [];
  return paragraphs.map((p) => p.text).join("\n");
};

const VariantRow = ({
  canEdit,
  canDelete,
  variant,
  count,
  index,
  clauseId,
  onPromote,
}: {
  variant: VariantItem;
  count: number;
  index: number;
  clauseId: string;
  canEdit: boolean;
  canDelete: boolean;
  onPromote: (body: ClauseParagraph[]) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [promoting, setPromoting] = useState(false);

  const deleteVariant = useMutation({
    mutationFn: resourceMutation({
      mutation: "deleteClauseVariant",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async () =>
        await deletedOrGone("clause_variant_not_found", async () =>
          unwrapApiResponse(
            await invokeCapability("clauses.variants.delete", async (request) =>
              api
                .clauses({ clauseId })
                .variants({ variantId: variant.id })
                .delete(undefined, request),
            ),
          ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        type: "success",
        title: t("clauses.variantDeleted"),
      });
      setDeleteOpen(false);
    },
    onError: (error) => {
      notifyUserError(error, t("clauses.deleteFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });

  const handlePromote = async () => {
    const body = isClauseParagraphs(variant.body) ? variant.body : [];
    if (body.length === 0) {
      return;
    }

    setPromoting(true);
    const promoted = await onPromote(body);
    setPromoting(false);
    if (!promoted) {
      return;
    }

    stellaToast.add({
      type: "success",
      title: t("clauses.variantPromoted"),
    });
    setPromoteOpen(false);
  };

  const rowRef = useRef<HTMLLIElement>(null);
  const format = useFormatter();
  const body = isClauseParagraphs(variant.body) ? variant.body : [];
  return (
    <li ref={rowRef} className="flex items-start gap-2 py-4">
      {canEdit && (
        <ReorderHandle
          itemId={variant.id}
          rowRef={rowRef}
          label={`${variant.label}, ${t("common.moveUp")} / ${t("common.moveDown")}`}
          positionLabel={t("common.dragAndDrop.movedToPosition", {
            itemName: variant.label,
            position: format.number(index + 1),
            total: format.number(count),
          })}
        />
      )}
      <span className="text-muted-foreground w-7 shrink-0 self-baseline text-center text-xs tabular-nums">
        #{format.number(index + 1)}
      </span>
      <div className="min-w-0 flex-1 space-y-2 self-baseline wrap-anywhere">
        <span className="font-semibold" dir="auto">
          {variant.label}
        </span>
        {body.length > 0 && <ClauseBody paragraphs={body} />}
        {canEdit && (
          <div className="text-muted-foreground flex flex-wrap gap-4 text-xs">
            <Button
              variant="muted"
              size="inline"
              onClick={() => setEditOpen(true)}
            >
              {t("common.edit")}
            </Button>
            <Button
              variant="muted"
              size="inline"
              onClick={() => setPromoteOpen(true)}
            >
              {t("clauses.useAsMainBody")}
            </Button>
          </div>
        )}
      </div>
      {canDelete && (
        <>
          <Button
            aria-label={t("common.delete")}
            onClick={() => setDeleteOpen(true)}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon />
          </Button>
          <AlertDialog onOpenChange={setDeleteOpen} open={deleteOpen}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("common.delete")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("common.deleteConfirmDescription", {
                    name: variant.label,
                  })}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <DecisionBar
                  footer
                  cancel={
                    <AlertDialogClose render={<Button variant="outline" />}>
                      {t("common.cancel")}
                    </AlertDialogClose>
                  }
                  main={
                    <Button
                      disabled={deleteVariant.isPending}
                      disabledReason={t("common.deleting")}
                      onClick={() => {
                        deleteVariant.mutate();
                      }}
                      variant="destructive"
                    >
                      {t("common.delete")}
                    </Button>
                  }
                />
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        </>
      )}

      {canEdit && (
        <>
          <AlertDialog onOpenChange={setPromoteOpen} open={promoteOpen}>
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  {t("clauses.useAsMainBody")}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {t("clauses.confirmUseAsMainBody")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <DecisionBar
                  footer
                  cancel={
                    <AlertDialogClose render={<Button variant="outline" />}>
                      {t("common.cancel")}
                    </AlertDialogClose>
                  }
                  main={
                    <Button
                      disabled={promoting}
                      disabledReason={t("common.saving")}
                      onClick={() => {
                        detached(handlePromote(), "clause-detail.promote");
                      }}
                    >
                      {t("clauses.useAsMainBody")}
                    </Button>
                  }
                />
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>

          <VariantFormDialog
            clauseId={clauseId}
            onOpenChange={setEditOpen}
            open={editOpen}
            variant={variant}
          />
        </>
      )}
    </li>
  );
};

// ── Variant Form Dialog ──────────────────────────────

const VariantFormDialog = ({
  clauseId,
  open,
  onOpenChange,
  variant,
}: {
  clauseId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  variant?: VariantItem;
}) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-seeds from `variant`
        (edit) or resets to blank (create) without an effect, matching
        ClauseFormDialog. */}
    {open ? (
      <VariantFormDialogBody
        clauseId={clauseId}
        onOpenChange={onOpenChange}
        variant={variant}
      />
    ) : null}
  </Dialog>
);

const VariantFormDialogBody = ({
  clauseId,
  onOpenChange,
  variant,
}: {
  clauseId: string;
  onOpenChange: (open: boolean) => void;
  variant: VariantItem | undefined;
}) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const [openedVariant] = useState(variant);
  const isEdit = !!openedVariant;
  const [label, setLabel] = useState(() => variant?.label ?? "");
  const [bodyText, setBodyText] = useState(() =>
    variant ? variantBodyToText(variant.body) : "",
  );
  const saveVariant = useMutation({
    mutationFn: resourceMutation({
      mutation: "saveClauseVariant",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (payload: {
        label: string;
        body: { text: string }[];
      }) =>
        openedVariant === undefined
          ? unwrapApiResponse(
              await idempotentSubmit.run({
                operation: `clauses.${clauseId}.variants.create`,
                body: payload,
                send: async (creationPayload, replay) =>
                  await invokeCapability(
                    "clauses.variants.create",
                    async (request) =>
                      api.clauses({ clauseId }).variants.put(creationPayload, {
                        ...request,
                        headers: {
                          "Idempotency-Key": replay.headers["Idempotency-Key"],
                          ...request.headers,
                        },
                      }),
                  ),
              }),
            )
          : unwrapApiResponse(
              await invokeCapability(
                "clauses.variants.update",
                async (request) =>
                  api
                    .clauses({ clauseId })
                    .variants({ variantId: openedVariant.id })
                    .post(
                      {
                        ...payload,
                        expectedUpdatedAt: openedVariant.updatedAt,
                      },
                      request,
                    ),
              ),
            ),
    }),
    onSuccess: () => {
      stellaToast.add({
        type: "success",
        title: isEdit
          ? t("clauses.variantUpdated")
          : t("clauses.variantCreated"),
      });
      onOpenChange(false);
    },
    onError: (error) => {
      notifyUserError(error, t("clauses.saveFailed"), {
        description: userErrorFromThrown(error, t("common.unexpectedError")),
      });
    },
  });
  const saving = saveVariant.isPending;

  const handleSave = () => {
    if (!label.trim()) {
      return;
    }

    saveVariant.mutate({
      label: label.trim(),
      body: bodyText.split("\n").map((line) => ({ text: line })),
    });
  };

  return (
    <DialogPopup className="sm:max-w-md">
      <DialogFormState
        dirty={
          label !== (variant?.label ?? "") ||
          bodyText !== (variant ? variantBodyToText(variant.body) : "")
        }
        onDiscard={() => {
          setLabel(variant?.label ?? "");
          setBodyText(variant ? variantBodyToText(variant.body) : "");
        }}
      />
      <DialogHeader>
        <DialogTitle>
          {isEdit ? t("clauses.editVariant") : t("clauses.addVariant")}
        </DialogTitle>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="variant-label">{t("clauses.variantLabel")}</Label>
          <Input
            id="variant-label"
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t("clauses.variantLabelPlaceholder")}
            value={label}
          />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="variant-body">{t("clauses.body")}</Label>
          <div className="border-input rounded-lg border p-4">
            <Textarea
              inline
              rows={6}
              className="min-h-38 sm:min-h-44"
              id="variant-body"
              onChange={(e) => setBodyText(e.target.value)}
              value={bodyText}
            />
          </div>
        </div>
      </DialogPanel>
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
              disabled={saving || !label.trim()}
              disabledReason={
                saving ? t("common.saving") : t("common.enterName")
              }
              onClick={handleSave}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};

// ── History Tab ──────────────────────────────────────

const HistoryTab = ({
  clauseId,
  currentBody,
  versions,
  onRestore,
}: {
  clauseId: string;
  currentBody: ClauseParagraph[];
  versions: VersionItem[];
  onRestore: (versionId: string) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [diffResult, setDiffResult] = useState<ParagraphDiff[] | null>(null);
  const [loading, setLoading] = useState(false);
  // Bumped on every click so a slow response for an earlier version cannot
  // clobber the diff of a version selected later (or after a toggle-off).
  const requestGenerationRef = useRef(0);

  const handleVersionClick = async (versionId: string) => {
    if (selectedId === versionId) {
      requestGenerationRef.current += 1;
      setSelectedId(null);
      setDiffResult(null);
      setLoading(false);
      return;
    }

    requestGenerationRef.current += 1;
    const generation = requestGenerationRef.current;
    setSelectedId(versionId);
    setLoading(true);
    setDiffResult(null);

    const { data, error } = await api
      .clauses({ clauseId })
      .versions({ versionId })
      .get();

    if (generation !== requestGenerationRef.current) {
      // A newer click superseded this request; the winning request owns the
      // loading flag and diff state, so drop this stale response entirely.
      return;
    }

    setLoading(false);

    if (error) {
      notifyUserError(error, t("clauses.loadFailed"), {
        description: userErrorMessage(error, t("common.unexpectedError")),
      });
      setSelectedId(null);
      return;
    }

    if (data instanceof Response) {
      setSelectedId(null);
      return;
    }

    const oldBody = isClauseParagraphs(data.body) ? data.body : [];
    const diff = diffClauseBodies(oldBody, currentBody);
    setDiffResult(diff);
  };

  if (versions.length === 0) {
    return null;
  }
  return (
    <div className="mt-4 space-y-4">
      <div className="rounded-lg border">
        <ul className="divide-y">
          {versions.map((ver) => (
            <VersionRow
              isSelected={selectedId === ver.id}
              key={ver.id}
              onRestore={onRestore}
              onToggleDiff={() => {
                detached(
                  handleVersionClick(ver.id),
                  "clause-detail.version-click",
                );
              }}
              version={ver}
            />
          ))}
        </ul>
      </div>

      {loading && (
        <div className="flex items-center justify-center py-4">
          <Loader className="size-4" label={t("common.loading")} size="sm" />
        </div>
      )}

      {diffResult && (
        <div className="rounded-lg border p-4">
          <Heading className="mb-3" level={4} variant="label">
            {t("clauses.compareWithCurrent")}
          </Heading>
          {diffResult.every((d) => d.status === "equal") ? (
            <p className="text-muted-foreground text-sm">
              {t("clauses.noChanges")}
            </p>
          ) : (
            <ClauseDiffView diffs={diffResult} />
          )}
        </div>
      )}
    </div>
  );
};

const VersionRow = ({
  version,
  isSelected,
  onToggleDiff,
  onRestore,
}: {
  version: VersionItem;
  isSelected: boolean;
  onToggleDiff: () => void;
  onRestore: (versionId: string) => Promise<boolean>;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const handleRestore = async () => {
    setRestoring(true);
    const restored = await onRestore(version.id);
    setRestoring(false);
    if (!restored) {
      return;
    }

    stellaToast.add({
      type: "success",
      title: t("clauses.versionRestored"),
    });
    setRestoreOpen(false);
  };

  return (
    <li className="flex items-center gap-2 px-2">
      <Button
        aria-pressed={isSelected}
        className="flex-1 justify-between"
        selected={isSelected}
        onClick={onToggleDiff}
        size="row"
        variant="ghost"
      >
        <span className="font-medium">
          {t("common.versionLabel", {
            version: String(version.version),
          })}
        </span>
        <span className="text-muted-foreground">
          {format.dateTime(
            new Date(version.createdAt),
            MEDIUM_DATE_SHORT_TIME_FORMAT,
          )}
        </span>
      </Button>
      <AlertDialog onOpenChange={setRestoreOpen} open={restoreOpen}>
        <Button
          aria-label={t("clauses.restoreVersion")}
          onClick={() => setRestoreOpen(true)}
          size="icon-xs"
          variant="ghost"
        >
          <RotateCcwIcon />
        </Button>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("clauses.restoreVersion")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("clauses.confirmRestoreVersion")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("common.cancel")}
                </AlertDialogClose>
              }
              main={
                <Button
                  disabled={restoring}
                  disabledReason={t("common.restoring")}
                  onClick={() => {
                    detached(handleRestore(), "clause-detail.restore");
                  }}
                >
                  {t("clauses.restoreVersion")}
                </Button>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </li>
  );
};
