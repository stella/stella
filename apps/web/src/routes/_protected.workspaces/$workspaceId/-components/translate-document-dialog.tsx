import { useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
/**
 * Unified document translation trigger and background run dialog.
 *
 * A run produces the final document server-side. The dialog can be closed
 * while the run is in progress; the mounted toolbar keeps polling and posts a
 * toast with an Open action when the output is ready.
 */
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "@stll/ui/dialog";
import {
  useExternalSyncEffect,
  useIsMounted,
  useKeyedState,
  useLatestCallback,
} from "@stll/ui/effects";
import { LanguagesIcon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { stellaToast } from "@stll/ui/toast";

import { DOCUMENT_TRANSLATION_TARGET_CODES } from "@/components/document-language-picker.logic";
import {
  activeTranslationChoice,
  canStartDocumentTranslation,
  canTranslateDocument,
  commentPolicyStateForSource,
  DEFAULT_TRANSLATION_CHOICE,
  defaultDocumentTranslationTarget,
  type DocumentTranslationCommentPolicy,
  type DocumentTranslationCommentPolicyState,
  documentTranslationRunFailureKey,
  openDocumentTranslationOutput,
  type TranslationChoice,
} from "@/components/translate-document-dialog.logic";
import { useAsyncOwner } from "@/hooks/use-async-owner";
import { useLastTranslationTarget } from "@/hooks/use-last-translation-target";
import { useMessageLocale } from "@/i18n/message-locale";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import type { DeepLTargetLanguageCode } from "@/lib/deepl/languages";
import { deepLAvailabilityOptions } from "@/lib/deepl/queries";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import {
  CapabilityAction,
  useActionCapabilities,
} from "@/lib/organization/feature-access/capability-actions";
import { ensureRouteQueryData } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { entityOptions } from "@/lib/workspaces/queries/entities";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { DocumentLanguagePicker } from "@/routes/_protected.workspaces/$workspaceId/-components/document-language-picker";
import {
  documentTranslationPreparationOptions,
  type DocumentTranslationRun,
  documentTranslationRunOptions,
  isDocumentTranslationRunActive,
} from "@/routes/_protected.workspaces/$workspaceId/-components/document-translation-queries";

type TranslateDocumentDialogCommonProps = {
  workspaceId: string;
  viewId: string;
  entityId: string;
  fieldId: string;
  entityVersionKey: number | string;
  isDocx: boolean;
  /** Disable when the underlying field is missing or the user cannot create output. */
  disabled?: boolean | undefined;
};

type TranslateDocumentDialogProps = TranslateDocumentDialogCommonProps &
  (
    | {
        mode?: "trigger" | undefined;
        onOpenChange?: never;
        open?: never;
        renderOpener?: never;
        returnFocus?: never;
      }
    | {
        /** The caller draws what opens the dialog; the dialog stays the owner. */
        mode: "opener";
        onOpenChange?: never;
        open?: never;
        renderOpener: (openDialog: () => void) => ReactNode;
        /** The control the focus goes back to: a menu item is gone by then. */
        returnFocus: RefObject<HTMLButtonElement | null>;
      }
    | {
        mode: "controlled";
        onOpenChange: (open: boolean) => void;
        open: boolean;
        renderOpener?: never;
        returnFocus?: never;
      }
  );

type TranslationStartDisabledReasonOptions = {
  isStarting: boolean;
  isRunning: boolean;
  isLoadingRun: boolean;
  isDeepL: boolean;
  availabilityKnown: boolean;
  canUseDeepL: boolean;
  isDocx: boolean;
  canUseAI: boolean;
  hasPreparedVersion: boolean;
  preparationFailed: boolean;
  t: (
    key:
      | "bilingualTranslate.review.starting"
      | "translate.dialog.translating"
      | "common.loading"
      | "translate.dialog.notConfigured"
      | "translate.dialog.docxOnly"
      | "translate.dialog.providerUnavailable"
      | "translate.error.title"
      | "translate.dialog.waitForDocument"
      | "translate.dialog.commentsDescription",
  ) => string;
};

const translationStartDisabledReason = ({
  isStarting,
  isRunning,
  isLoadingRun,
  isDeepL,
  availabilityKnown,
  canUseDeepL,
  isDocx,
  canUseAI,
  hasPreparedVersion,
  preparationFailed,
  t,
}: TranslationStartDisabledReasonOptions) => {
  if (isStarting) {
    return t("bilingualTranslate.review.starting");
  }
  if (isRunning) {
    return t("translate.dialog.translating");
  }
  if (isLoadingRun || (isDeepL && !availabilityKnown)) {
    return t("common.loading");
  }
  if (isDeepL && !canUseDeepL) {
    return t("translate.dialog.notConfigured");
  }
  if (!isDeepL && !isDocx) {
    return t("translate.dialog.docxOnly");
  }
  if (!isDeepL && !canUseAI) {
    return t("translate.dialog.providerUnavailable");
  }
  if (!isDeepL && !hasPreparedVersion) {
    return preparationFailed
      ? t("translate.error.title")
      : t("translate.dialog.waitForDocument");
  }
  return t("translate.dialog.commentsDescription");
};

export const TranslateDocumentDialog = (
  props: TranslateDocumentDialogProps,
) => {
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });
  // A started job belongs to the file and keeps polling through version
  // changes. Consent to translate comments belongs to just one revision.
  return (
    <TranslationSession
      key={JSON.stringify([
        activeOrganizationId,
        props.workspaceId,
        props.viewId,
        props.entityId,
        props.fieldId,
      ])}
      {...props}
      activeOrganizationId={activeOrganizationId}
    />
  );
};

const TranslationSession = (
  props: TranslateDocumentDialogProps & { activeOrganizationId: string },
) => {
  const { activeOrganizationId } = props;
  const isMounted = useIsMounted();
  const idempotentSubmit = useIdempotentSubmit();
  const {
    workspaceId,
    viewId,
    entityId,
    fieldId,
    entityVersionKey,
    isDocx,
    disabled = false,
  } = props;
  const t = useTranslations();
  const locale = useMessageLocale();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { lastTarget, rememberTarget } = useLastTranslationTarget();

  const [triggerOpen, setTriggerOpen] = useState(false);
  const open = props.mode === "controlled" ? props.open : triggerOpen;
  const dialog = useAsyncOwner(JSON.stringify([open, entityVersionKey]));
  const {
    data: availability,
    error: availabilityError,
    isFetching: isFetchingAvailability,
  } = useQuery(
    deepLAvailabilityOptions({ organizationId: activeOrganizationId, open }),
  );
  const setDialogOpen = (nextOpen: boolean) => {
    if (props.mode === "controlled") {
      props.onOpenChange(nextOpen);
      return;
    }
    setTriggerOpen(nextOpen);
  };
  const [selectedChoice, setChoice] = useState<TranslationChoice>(
    DEFAULT_TRANSLATION_CHOICE,
  );
  const [targetSelection, setTargetSelection] =
    useState<DeepLTargetLanguageCode | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [commentPolicyState, setCommentPolicyState] =
    useKeyedState<DocumentTranslationCommentPolicyState>(entityVersionKey, {
      type: "unchecked",
    });
  const activeCommentPolicyState = commentPolicyStateForSource({
    state: commentPolicyState,
    entityId,
    fieldId,
  });
  const preparationQuery = useQuery({
    ...documentTranslationPreparationOptions({
      workspaceId,
      entityId,
      fieldId,
      entityVersionKey,
    }),
    enabled: open && isDocx && runId === null,
  });
  const commentsFound =
    activeCommentPolicyState.type === "required" ||
    preparationQuery.data?.hasComments === true;
  const commentPolicy =
    activeCommentPolicyState.type === "required"
      ? activeCommentPolicyState.policy
      : null;
  const selectCommentPolicy = (policy: DocumentTranslationCommentPolicy) =>
    setCommentPolicyState({
      type: "required",
      entityId,
      fieldId,
      policy,
    });
  const terminalNotifiedRunRef = useRef<string | null>(null);
  const pollingErrorRunRef = useRef<string | null>(null);
  const preparationErrorRef = useRef<unknown>(null);
  const availabilityErrorRef = useRef<unknown>(null);

  let availabilityDescription = t("translate.dialog.notConfigured");
  if (isFetchingAvailability) {
    availabilityDescription = t("common.loading");
  } else if (availabilityError !== null) {
    availabilityDescription = userErrorFromThrown(
      availabilityError,
      t("errors.actionFailed"),
    );
  }
  const canUseDeepL = availability?.configured === true;
  const actionCapabilities = useActionCapabilities({
    capability: isDocx ? "translation" : "deepl",
  });
  const translationCapability =
    actionCapabilities.capabilities[isDocx ? "translation" : "deepl"];
  const canUseAI = actionCapabilities.capabilities.ai.type === "available";
  const choice =
    !canUseAI && canUseDeepL
      ? "translated:deepl"
      : activeTranslationChoice({
          selected: selectedChoice,
          canUseDeepL,
          isDocx,
        });
  const isDeepL = choice === "translated:deepl";
  const targetLang =
    targetSelection ??
    defaultDocumentTranslationTarget({
      lastUsedTarget: lastTarget,
      supportedTargets: DOCUMENT_TRANSLATION_TARGET_CODES,
      uiLocale: locale,
    });
  const runQuery = useQuery({
    ...documentTranslationRunOptions({
      workspaceId,
      runId: runId ?? "",
    }),
    enabled: runId !== null,
  });

  const openOutput = useLatestCallback(async (run: DocumentTranslationRun) => {
    const { outputEntityId, outputFieldId } = run;
    if (!outputEntityId || !outputFieldId) {
      return;
    }

    const result = await Result.tryPromise(
      async () =>
        await openDocumentTranslationOutput({
          isCurrent: dialog.isCurrent,
          closeDialog: () => setDialogOpen(false),
          prepareDestination: async () =>
            await ensureRouteQueryData(
              queryClient,
              entityOptions(workspaceId, outputEntityId),
            ),
          navigate: async () =>
            await navigate({
              to: "/workspaces/$workspaceId/$viewId/document",
              params: { workspaceId, viewId },
              search: { entity: outputEntityId, field: outputFieldId },
            }),
        }),
    );
    if (!Result.isError(result)) {
      return;
    }

    analytics.captureError(result.error, {
      fingerprintKey: "TranslateDocumentDialog:failure",
      scope: { type: "handler", handlerId: "TranslateDocumentDialog:failure" },
    });
    if (!isMounted()) {
      return;
    }
    notifyUserError(result.error, t("translate.error.title"), {
      description: userErrorFromThrown(result.error, t("errors.actionFailed")),
    });
    if (dialog.isCurrent()) {
      setDialogOpen(true);
    }
  });

  useExternalSyncEffect(() => {
    if (
      availabilityError !== null &&
      availabilityErrorRef.current !== availabilityError
    ) {
      availabilityErrorRef.current = availabilityError;
      analytics.captureError(availabilityError, {
        fingerprintKey: "TranslateDocumentDialog:availabilityError",
        scope: {
          type: "handler",
          handlerId: "TranslateDocumentDialog:availabilityError",
        },
      });
      notifyUserError(availabilityError, t("translate.error.title"), {
        description: userErrorFromThrown(
          availabilityError,
          t("errors.actionFailed"),
        ),
      });
    }
    if (
      preparationQuery.error !== null &&
      preparationErrorRef.current !== preparationQuery.error
    ) {
      preparationErrorRef.current = preparationQuery.error;
      analytics.captureError(preparationQuery.error, {
        fingerprintKey: "TranslateDocumentDialog:failure-2",
        scope: {
          type: "handler",
          handlerId: "TranslateDocumentDialog:failure-2",
        },
      });
    }
    const run = runQuery.data?.run;
    if (
      runQuery.error !== null &&
      runId !== null &&
      pollingErrorRunRef.current !== runId
    ) {
      pollingErrorRunRef.current = runId;
      analytics.captureError(runQuery.error, {
        fingerprintKey: "TranslateDocumentDialog:failure-3",
        scope: {
          type: "handler",
          handlerId: "TranslateDocumentDialog:failure-3",
        },
      });
      notifyUserError(runQuery.error, t("translate.error.title"), {
        description: userErrorFromThrown(
          runQuery.error,
          t("errors.actionFailed"),
        ),
      });
      return;
    }
    if (!run || runId === null || terminalNotifiedRunRef.current === runId) {
      return;
    }
    if (run.status === "completed") {
      terminalNotifiedRunRef.current = runId;
      stellaToast.add({
        title: t("translate.success.title"),
        description: t("translate.success.description", {
          fileName:
            run.outputFileName ?? t("translate.dialog.translatedDocument"),
        }),
        type: "success",
        timeout: 10_000,
        ...(run.outputEntityId && run.outputFieldId
          ? {
              action: {
                label: t("common.open"),
                onClick: () => {
                  detached(openOutput(run), "translate-document-dialog.open");
                },
              },
            }
          : {}),
      });
      detached(
        // The translation is a new document. The open source document did not
        // change and must not refetch in place, which would reload Folio.
        invalidateChangedEntities({ queryClient, workspaceId, entityIds: [] }),
        "translate-document-dialog.invalidate-entities",
      );
      return;
    }
    if (run.status === "failed" || run.status === "cancelled") {
      terminalNotifiedRunRef.current = runId;
      notifyUserProblem("document-translation", t("translate.error.title"), {
        description: t(documentTranslationRunFailureKey(run.errorCode)),
      });
    }
  }, [
    analytics,
    availabilityError,
    entityId,
    openOutput,
    preparationQuery.error,
    runQuery.data,
    runQuery.error,
    runId,
    queryClient,
    t,
    workspaceId,
  ]);

  const translateMutation = useMutation({
    mutationFn: async () => {
      const client = api.workspaces({
        workspaceId: toSafeId<"workspace">(workspaceId),
      })["document-translations"].runs;
      const common = {
        entityId: toSafeId<"entity">(entityId),
        fieldId: toSafeId<"field">(fieldId),
        ...(commentPolicy === null ? {} : { commentPolicy }),
        targetLang,
      };
      const body = (() => {
        switch (choice) {
          case "translated:deepl":
            return {
              ...common,
              output: "translated",
              engine: "deepl",
            } as const;
          case "translated:ai":
          case "bilingual:ai":
            return {
              ...common,
              output: choice === "translated:ai" ? "translated" : "bilingual",
              engine: "ai",
              entityVersionId:
                preparationQuery.data?.entityVersionId ??
                panic("AI translation started without a prepared version"),
            } as const;
          default:
            choice satisfies never;
            return panic(`Unhandled choice: ${String(choice)}`);
        }
      })();
      const data = unwrapApiResponse(
        await idempotentSubmit.run({
          operation: `translations.${workspaceId}.create`,
          body,
          send: client.post,
        }),
      );
      return {
        data,
        origin: dialog,
        submittedTarget: targetLang,
      };
    },
    onSuccess: ({ data, origin, submittedTarget }) => {
      if (!isMounted()) {
        return;
      }
      if (data.type === "commentPolicyRequired") {
        if (!origin.isCurrent()) {
          return;
        }
        setCommentPolicyState({
          type: "required",
          entityId,
          fieldId,
          policy: null,
        });
        return;
      }
      rememberTarget(submittedTarget);
      setRunId(data.runId);
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "TranslateDocumentDialog:failure-4",
        scope: {
          type: "handler",
          handlerId: "TranslateDocumentDialog:failure-4",
        },
      });
      if (!isMounted()) {
        return;
      }
      notifyUserError(error, t("translate.error.title"), {
        description: userErrorFromThrown(error, t("errors.actionFailed")),
      });
    },
  });

  const run = runQuery.data?.run;
  const isStarting = translateMutation.isPending;
  const isLoadingRun = runId !== null && runQuery.isPending;
  const isRunning = run ? isDocumentTranslationRunActive(run.status) : false;
  const startDisabledReason = translationStartDisabledReason({
    isStarting,
    isRunning,
    isLoadingRun,
    isDeepL,
    availabilityKnown: availability !== undefined,
    canUseDeepL,
    isDocx,
    canUseAI,
    hasPreparedVersion: preparationQuery.data !== undefined,
    preparationFailed: preparationQuery.isError,
    t,
  });
  const canStart =
    (isDeepL ? canUseDeepL : canUseAI) &&
    canTranslateDocument({ canUseDeepL, isDocx }) &&
    canStartDocumentTranslation({
      canUseDeepL,
      isDeepL,
      isLoadingRun,
      isRunning,
      isStarting,
      hasCommentPolicy: commentPolicy !== null,
      hasPreparedAiVersion: preparationQuery.data !== undefined,
      requiresCommentPolicy: commentsFound,
    });

  const openDialog = () => {
    if (translationCapability.type !== "available") {
      return;
    }
    if (run && !isRunning) {
      setRunId(null);
      setCommentPolicyState({ type: "unchecked" });
    }
    setDialogOpen(true);
  };

  return (
    <Dialog
      onOpenChange={(nextOpen) => {
        if (nextOpen) {
          openDialog();
          return;
        }
        setDialogOpen(false);
      }}
      open={open}
    >
      {props.mode === "opener" && props.renderOpener(openDialog)}
      {(props.mode === undefined || props.mode === "trigger") && (
        <CapabilityAction
          action={{ capability: isDocx ? "translation" : "deepl" }}
          surface="control"
        >
          {(capabilityProps) => (
            <DialogTrigger
              disabled={disabled}
              render={
                <Button
                  aria-label={t("common.translate")}
                  disabled={disabled}
                  disabledReason={t("translate.dialog.waitForDocument")}
                  size="icon-xs"
                  tooltip={t("common.translate")}
                  variant="ghost"
                >
                  <LanguagesIcon className="size-3.5" />
                </Button>
              }
              {...capabilityProps}
            />
          )}
        </CapabilityAction>
      )}
      <DialogPopup finalFocus={props.returnFocus}>
        <DialogFormState
          dirty={
            runId === null &&
            (selectedChoice !== DEFAULT_TRANSLATION_CHOICE ||
              targetSelection !== null ||
              commentPolicyState.type !== "unchecked")
          }
          onDiscard={() => {
            setChoice(DEFAULT_TRANSLATION_CHOICE);
            setTargetSelection(null);
            setCommentPolicyState({ type: "unchecked" });
          }}
        />
        <DialogHeader>
          <DialogTitle>{t("translate.dialog.title")}</DialogTitle>
          <DialogDescription>
            {t("translate.dialog.description")}
          </DialogDescription>
        </DialogHeader>

        <DialogPanel>
          {run && (isRunning || run.status === "completed") ? (
            <div
              aria-busy={isRunning || undefined}
              className="flex flex-col items-start gap-3"
              role="status"
            >
              <p className="text-sm font-medium">
                {run.status === "completed"
                  ? t("translate.dialog.completed")
                  : t("translate.dialog.translating")}
              </p>
              {isRunning && (
                <Loader className="size-4" size="sm" variant="decorative" />
              )}
              <p className="text-muted-foreground text-xs tabular-nums">
                {t("translate.dialog.progressCount", {
                  completed: String(run.completed),
                  total: String(run.total),
                })}
              </p>
              {run.status === "completed" &&
              run.outputEntityId &&
              run.outputFieldId ? (
                <Button
                  onClick={() => {
                    detached(openOutput(run), "translate-document-dialog.open");
                  }}
                >
                  {t("common.open")}
                </Button>
              ) : null}
              {run.status !== "completed" ? (
                <p className="text-muted-foreground text-xs">
                  {t("translate.dialog.backgroundHint")}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">
                  {t("translate.dialog.outputLabel")}
                </legend>
                <RadioCard
                  checked={choice === "translated:ai"}
                  disabled={!isDocx || !canUseAI}
                  label={t("translate.dialog.translatedDocumentAi")}
                  onChange={() => setChoice("translated:ai")}
                  description={t("translate.dialog.aiDescription")}
                  value="translated:ai"
                />
                <RadioCard
                  checked={choice === "bilingual:ai"}
                  disabled={!isDocx || !canUseAI}
                  label={t("translate.dialog.bilingualDocument")}
                  onChange={() => setChoice("bilingual:ai")}
                  description={t("translate.dialog.bilingualDescription")}
                  value="bilingual:ai"
                />
                {!isDocx ? (
                  <p className="text-muted-foreground text-xs">
                    {t("translate.dialog.docxOnly")}
                  </p>
                ) : null}
                <RadioCard
                  checked={choice === "translated:deepl"}
                  disabled={!canUseDeepL}
                  label={t("translate.dialog.translatedDocument")}
                  onChange={() => setChoice("translated:deepl")}
                  description={t("translate.dialog.deeplDescription")}
                  value="translated:deepl"
                />
                {!canUseDeepL ? (
                  <p className="text-muted-foreground text-xs">
                    {availabilityDescription}
                  </p>
                ) : null}
              </fieldset>
              <DocumentLanguagePicker
                id="translate-target"
                label={t("translate.dialog.targetLanguage")}
                onChange={(language) => setTargetSelection(language)}
                value={targetLang}
              />
              {commentsFound ? (
                <fieldset className="flex flex-col gap-2">
                  <legend className="text-sm font-medium">
                    {t("folio.comments.visibility")}
                  </legend>
                  <p className="text-muted-foreground text-xs">
                    {t("translate.dialog.commentsDescription")}
                  </p>
                  <RadioCard
                    checked={commentPolicy === "original"}
                    disabled={false}
                    label={t("translate.dialog.commentsOriginal")}
                    onChange={() => selectCommentPolicy("original")}
                    description={t(
                      "translate.dialog.commentsOriginalDescription",
                    )}
                    name="comment-policy"
                    value="original"
                  />
                  <RadioCard
                    checked={commentPolicy === "original-and-translated"}
                    disabled={false}
                    label={t("translate.dialog.commentsBoth")}
                    onChange={() =>
                      selectCommentPolicy("original-and-translated")
                    }
                    description={t("translate.dialog.commentsBothDescription")}
                    name="comment-policy"
                    value="original-and-translated"
                  />
                  <RadioCard
                    checked={commentPolicy === "translated"}
                    disabled={false}
                    label={t("translate.dialog.commentsTranslated")}
                    onChange={() => selectCommentPolicy("translated")}
                    description={t(
                      "translate.dialog.commentsTranslatedDescription",
                    )}
                    name="comment-policy"
                    value="translated"
                  />
                </fieldset>
              ) : null}
            </div>
          )}
        </DialogPanel>

        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose
                render={
                  <Button
                    disabled={isStarting}
                    disabledReason={t("bilingualTranslate.review.starting")}
                    variant="outline"
                  />
                }
              >
                {t("common.close")}
              </DialogClose>
            }
            main={
              !run || (!isRunning && run.status !== "completed") ? (
                <Button
                  disabled={!canStart}
                  disabledReason={startDisabledReason}
                  onClick={() => translateMutation.mutate()}
                >
                  {isStarting
                    ? t("bilingualTranslate.review.starting")
                    : t("common.translate")}
                </Button>
              ) : null
            }
          />
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
};

type RadioCardProps = {
  checked: boolean;
  disabled: boolean;
  label: string;
  description: string;
  name?: string | undefined;
  value: string;
  onChange: () => void;
};

const RadioCard = ({
  checked,
  disabled,
  label,
  description,
  name = "translation-choice",
  value,
  onChange,
}: RadioCardProps) => (
  <Label aria-label={label} variant="choice-card">
    <input
      checked={checked}
      className="accent-primary mt-0.5 size-4 shrink-0"
      disabled={disabled}
      name={name}
      onChange={onChange}
      type="radio"
      value={value}
    />
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className="text-sm font-medium">{label}</span>
      <span className="text-muted-foreground text-xs">{description}</span>
    </span>
  </Label>
);
