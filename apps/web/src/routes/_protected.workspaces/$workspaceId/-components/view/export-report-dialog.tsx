import { useState } from "react";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouteContext } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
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
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";

import { useSharedFlight } from "@/hooks/use-single-flight";
import type { TranslationKey } from "@/i18n/types";
import {
  captureSessionQueryOwner,
  isObservedSessionQueryOwner,
} from "@/lib/account/auth-query-owner";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { detached } from "@/lib/detached";
import { actionAdmissionOutcome } from "@/lib/errors/action-admission";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { knowledgeKeys } from "@/lib/knowledge/queries";
import { toSafeId } from "@/lib/safe-id";
import type { WorkspaceView } from "@/lib/types";
import { useResourceQuery } from "@/lib/workspace-realtime";
import {
  reportExportsKeys,
  reportTemplatesKeys,
} from "@/lib/workspaces/queries/report-exports";

import type {
  ReportExportRequest,
  ReportExportSubmission,
  ReportFormat,
} from "./export-report-dialog.logic";
import { REPORT_FORMATS } from "./export-report-dialog.logic";
import { ReportExportHistory } from "./report-export-history";
import { ReportExportRefusal } from "./report-export-refusal";
import {
  registerReportExportToast,
  useReportExportTrackingStore,
} from "./report-export-tracking";
import type { ReportExportDeliveryMode } from "./report-export-tracking";

const ERROR_CAPTURE = {
  submit: {
    fingerprintKey: "ExportReportDialogBody.submitRequest:failure",
    scope: {
      type: "handler",
      handlerId: "ExportReportDialogBody.submitRequest:failure",
    },
  },
  submitted: {
    fingerprintKey: "ExportReportDialogBody.submitRequest:failure-2",
    scope: {
      type: "handler",
      handlerId: "ExportReportDialogBody.submitRequest:failure-2",
    },
  },
  customize: {
    fingerprintKey: "ExportReportDialogBody.handleCustomize:failure",
    scope: {
      type: "handler",
      handlerId: "ExportReportDialogBody.handleCustomize:failure",
    },
  },
  navigate: {
    fingerprintKey: "ExportReportDialogBody.handleCustomize:failure-3",
    scope: {
      type: "handler",
      handlerId: "ExportReportDialogBody.handleCustomize:failure-3",
    },
  },
} as const;

const reportExportCaptureOptions = (request: ReportExportRequest) =>
  ({
    submit: {
      ...ERROR_CAPTURE.submit,
      scope: {
        type: "handler",
        handlerId: `report-export.submit.${request.mode}.${request.format ?? "docx"}`,
      },
    },
    started: {
      ...ERROR_CAPTURE.submitted,
      scope: {
        type: "handler",
        handlerId: `report-export.started.${request.mode}.${request.format ?? "docx"}`,
      },
    },
  }) as const;

/**
 * "Export report…" for a table view. The toolbar button opens a small dialog
 * (report template + delivery choice). On submit the export is enqueued and the
 * dialog closes. A workspace-level tracker owns progress after enqueue, so it
 * survives view switches and reloads. Receipt history is loaded only while the
 * dialog is open.
 */

/** The picker encodes each option as `<prefix><id>` so a single Select can mix
 * deployment built-ins with the org's stored report templates. */
const BUILTIN_PREFIX = "builtin:";
const STORED_PREFIX = "stored:";

type ExportReportControlProps = {
  initialMode?: ReportExportDeliveryMode;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  view: Pick<WorkspaceView, "id" | "unknownFilterCount">;
  workspaceId: string;
};

export const ExportReportControl = ({
  initialMode: initialModeProp,
  onOpenChange,
  open,
  view,
  workspaceId,
}: ExportReportControlProps) => {
  const initialMode = initialModeProp ?? "workspace";
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const requestedBy = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.id,
  });

  const handleStarted = (exportId: string, mode: ReportExportDeliveryMode) => {
    const toastId = stellaToast.loading(t("common.preparing"));
    registerReportExportToast(exportId, toastId);
    useReportExportTrackingStore
      .getState()
      .track({ exportId, mode, requestedBy, workspaceId });
    queryClient
      .invalidateQueries({ queryKey: reportExportsKeys.all(workspaceId) })
      .catch((error: unknown) =>
        analytics.captureError(error, {
          fingerprintKey: "ExportReportControl.handleStarted:failure",
          scope: { type: "handler", handlerId: `report-export.track.${mode}` },
        }),
      );
  };

  return (
    <ExportReportDialog
      initialMode={initialMode}
      onClose={() => onOpenChange(false)}
      onOpenChange={onOpenChange}
      onStarted={handleStarted}
      open={open}
      view={view}
      workspaceId={workspaceId}
    />
  );
};

type ExportReportDialogProps = {
  initialMode: ReportExportDeliveryMode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClose: () => void;
  onStarted: (exportId: string, mode: ReportExportDeliveryMode) => void;
  view: Pick<WorkspaceView, "id" | "unknownFilterCount">;
  workspaceId: string;
};

const ExportReportDialog = ({
  initialMode,
  open,
  onOpenChange,
  onClose,
  onStarted,
  view,
  workspaceId,
}: ExportReportDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open re-reads the template list and resets
        the picker to the preselected built-in. */}
    {open ? (
      <ExportReportDialogBody
        initialMode={initialMode}
        onClose={onClose}
        onStarted={onStarted}
        view={view}
        workspaceId={workspaceId}
      />
    ) : null}
  </Dialog>
);

const DELIVERY_MODES = [
  // Reuse the canonical "Save to matter" string rather than duplicating it.
  { mode: "workspace", labelKey: "templates.moveToMatter" },
  { mode: "download", labelKey: "common.download" },
] as const satisfies readonly {
  mode: ReportExportDeliveryMode;
  labelKey: TranslationKey;
}[];

type OfferedTemplates = {
  builtins: readonly { key: string }[];
  stored: readonly { id: string }[];
};

const firstTemplateValue = ({ builtins, stored }: OfferedTemplates) => {
  const builtin = builtins.at(0);
  if (builtin) {
    return `${BUILTIN_PREFIX}${builtin.key}`;
  }
  const storedTemplate = stored.at(0);
  return storedTemplate ? `${STORED_PREFIX}${storedTemplate.id}` : null;
};

type ExportReportDialogBodyProps = Omit<
  ExportReportDialogProps,
  "open" | "onOpenChange"
>;

const ExportReportDialogBody = ({
  onClose,
  onStarted,
  view,
  workspaceId,
  initialMode,
}: ExportReportDialogBodyProps) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (context) => context.user.activeOrganizationId,
  });
  const [templateValue, setTemplateValue] = useState<string | null>(null);
  const [mode, setMode] = useState<ReportExportDeliveryMode>(initialMode);
  const [format, setFormat] = useState<ReportFormat>("docx");
  // AI-drafted narrative (executive + per-contract summaries) is on by default;
  // turning it off skips every model call for a fast, deterministic export.
  const [aiNarrative, setAiNarrative] = useState(true);
  const [submission, setSubmission] = useState<ReportExportSubmission>({
    type: "ready",
  });
  const submitting = submission.type === "submitting";
  // Closing the dialog does not call the copy off; opened again, it repeats it.
  const customizeKey = [...reportTemplatesKeys.all(workspaceId), "customize"];
  const customizeSubmit = useIdempotentSubmit(customizeKey);
  const customize = useSharedFlight(customizeKey);

  const { data, isLoading, isError } = useResourceQuery({
    queryKey: reportTemplatesKeys.all(workspaceId),
    resourceReads: {
      resources: [RESOURCE_TYPE.REPORT_EXPORT, RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
    },
    queryFn: async ({ signal }) => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .reports.templates.get({ fetch: { signal } });
      return unwrapApiResponse(response);
    },
  });

  const builtins = data ? data.builtins : [];
  const stored = data ? data.stored : [];
  const hasTemplates = builtins.length + stored.length > 0;

  // Derive the selected value during render (Rule 1): default to the first
  // built-in (Due Diligence Report) until the user picks, no effect needed.
  const resolvedValue =
    templateValue ?? firstTemplateValue({ builtins, stored });

  const selectedName = (() => {
    if (!resolvedValue) {
      return "";
    }
    if (resolvedValue.startsWith(BUILTIN_PREFIX)) {
      const key = resolvedValue.slice(BUILTIN_PREFIX.length);
      return builtins.find((builtin) => builtin.key === key)?.name ?? "";
    }
    const id = resolvedValue.slice(STORED_PREFIX.length);
    return (
      stored.find((storedTemplate) => storedTemplate.id === id)?.name ?? ""
    );
  })();

  const submitRequest = async (request: ReportExportRequest) => {
    const capture = reportExportCaptureOptions(request);
    const owner = captureSessionQueryOwner(queryClient);
    setSubmission({ type: "submitting" });
    const result = await Result.tryPromise(async () => {
      const response = await api
        .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .reports.export.post(request);
      if (response.error) {
        return { status: "error" as const, error: response.error };
      }
      return { status: "success" as const, data: unwrapApiResponse(response) };
    });
    if (!isObservedSessionQueryOwner(queryClient, owner)) {
      return;
    }
    setSubmission({ type: "ready" });

    if (Result.isError(result)) {
      analytics.captureError(result.error, capture.submit);
      notifyUserError(result.error, t("workspaces.views.reportExport.failed"), {
        description: t("common.unexpectedError"),
      });
      return;
    }
    if (result.value.status === "error") {
      const error = toAPIError(result.value.error);
      analytics.captureError(error, capture.started);
      if (actionAdmissionOutcome(error)) {
        // Keep the refused request: fallback must change only its AI option.
        setSubmission({ type: "refused", request, error });
        return;
      }
      notifyUserError(
        toAPIError(result.value.error),
        t("workspaces.views.reportExport.failed"),
        {
          description: userErrorMessage(
            result.value.error,
            t("common.unexpectedError"),
          ),
        },
      );
      return;
    }

    onStarted(result.value.data.exportId, request.mode);
    // The dialog may have been closed, and opened again, in the meantime.
    if (isMounted()) {
      onClose();
    }
  };

  const handleSubmit = async () => {
    if (!resolvedValue) {
      return;
    }
    const templateRef = resolvedValue.startsWith(BUILTIN_PREFIX)
      ? {
          type: "builtin" as const,
          key: resolvedValue.slice(BUILTIN_PREFIX.length),
        }
      : {
          type: "stored" as const,
          templateId: toSafeId<"template">(
            resolvedValue.slice(STORED_PREFIX.length),
          ),
        };
    await submitRequest({
      templateRef,
      viewId: toSafeId<"workspaceView">(view.id),
      mode,
      format,
      aiNarrative,
    });
  };

  // "Customize" is offered only for a cloneable built-in: cloning it into the
  // org's templates is the one way to see and edit the layout in Template
  // Studio. The server marks which built-ins have a DOCX to clone.
  const selectedBuiltinKey = (() => {
    if (!resolvedValue?.startsWith(BUILTIN_PREFIX)) {
      return null;
    }
    const key = resolvedValue.slice(BUILTIN_PREFIX.length);
    const builtin = builtins.find((candidate) => candidate.key === key);
    return builtin?.cloneable ? key : null;
  })();

  const handleCustomize = async () => {
    if (selectedBuiltinKey === null) {
      return;
    }
    const owner = captureSessionQueryOwner(queryClient);
    const result = await Result.tryPromise(
      async () =>
        await customizeSubmit.run({
          operation: `reports.builtins.clone:${workspaceId}`,
          body: { key: selectedBuiltinKey },
          send: async (body, request) =>
            unwrapApiResponse(
              await api
                .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
                .reports.templates["clone-builtin"].post(body, request),
            ),
        }),
    );

    if (!isObservedSessionQueryOwner(queryClient, owner)) {
      return;
    }
    if (Result.isError(result)) {
      analytics.captureError(result.error, ERROR_CAPTURE.customize);
      notifyUserError(result.error, t("common.unexpectedError"));
      return;
    }

    // The clone lands in this dialog's template list and in the knowledge
    // templates list we navigate to; both hold a stale window long enough to
    // hide it, so drop them before leaving.
    detached(
      Promise.all([
        queryClient.invalidateQueries({
          queryKey: reportTemplatesKeys.all(workspaceId),
        }),
        queryClient.invalidateQueries({
          queryKey: knowledgeKeys.templates.all(activeOrganizationId),
        }),
      ]),
      "export-report-dialog.invalidate",
    );

    stellaToast.add({
      type: "success",
      title: t("workspaces.views.reportExport.customized"),
    });
    // A dialog closed while the copy was made leaves the page as it is.
    if (!isMounted()) {
      return;
    }
    onClose();
    const navigation = await Result.tryPromise(
      async () => await navigate({ to: "/knowledge/templates" }),
    );
    if (Result.isError(navigation)) {
      analytics.captureError(navigation.error, ERROR_CAPTURE.navigate);
    }
  };

  const submitDisabledReason = submitting
    ? t("common.preparing")
    : t("common.selectExportOptions");
  return (
    <DialogPopup className="sm:max-w-md">
      <DialogFormState
        dirty={
          templateValue !== null ||
          mode !== initialMode ||
          format !== "docx" ||
          !aiNarrative
        }
        onDiscard={() => {
          setTemplateValue(null);
          setMode(initialMode);
          setFormat("docx");
          setAiNarrative(true);
        }}
      />
      <ReportHeader view={view} />
      <DialogPanel className="flex max-h-[70dvh] flex-col gap-4 overflow-y-auto">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium" id="report-template-label">
            {t("workspaces.views.reportExport.templateLabel")}
          </span>
          <TemplateField
            disabled={submitting}
            isError={isError}
            isLoading={isLoading}
            builtins={builtins}
            hasTemplates={hasTemplates}
            onValueChange={(value) => {
              setTemplateValue(value);
              setSubmission({ type: "ready" });
            }}
            selectedName={selectedName}
            stored={stored}
            value={resolvedValue}
          />
          {selectedBuiltinKey !== null && (
            <CustomizeReportTemplateButton
              disabled={customize.pending || submitting}
              onCustomize={() => {
                detached(
                  customize.run(handleCustomize),
                  "export-report-dialog.customize",
                );
              }}
            />
          )}
        </div>

        <Label>
          <Checkbox
            checked={aiNarrative}
            disabled={submitting}
            onCheckedChange={(checked) => {
              setAiNarrative(checked);
              setSubmission({ type: "ready" });
            }}
          />
          {t("workspaces.views.reportExport.aiSummaries")}
        </Label>

        <ReportDeliveryAndFormatPicker
          disabled={submitting}
          format={format}
          mode={mode}
          onModeChange={(next) => {
            setMode(next);
            setSubmission({ type: "ready" });
          }}
          onChange={(next) => {
            setFormat(next);
            setSubmission({ type: "ready" });
          }}
        />

        {submission.type === "refused" && (
          <ReportExportRefusal
            request={submission.request}
            error={submission.error}
            onSubmit={(request) => {
              detached(submitRequest(request), "export-report-dialog.fallback");
            }}
          />
        )}
        <ReportExportHistory workspaceId={workspaceId} />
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
              disabled={submitting || !resolvedValue}
              disabledReason={submitDisabledReason}
              onClick={() => {
                detached(handleSubmit(), "export-report-dialog.submit");
              }}
              type="button"
            >
              {t("workspaces.views.reportExport.submit")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};

const CustomizeReportTemplateButton = ({
  disabled,
  onCustomize,
}: {
  disabled: boolean;
  onCustomize: () => void;
}) => {
  const t = useTranslations();
  return (
    <Button
      className="self-start"
      disabled={disabled}
      disabledReason={t("common.preparing")}
      onClick={onCustomize}
      size="sm"
      type="button"
      variant="ghost"
    >
      {t("common.customize")}
    </Button>
  );
};

const ReportDeliveryAndFormatPicker = ({
  disabled,
  format,
  mode,
  onModeChange,
  onChange,
}: {
  disabled: boolean;
  format: ReportFormat;
  mode: ReportExportDeliveryMode;
  onModeChange: (mode: ReportExportDeliveryMode) => void;
  onChange: (format: ReportFormat) => void;
}) => {
  const t = useTranslations();
  return (
    <>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="text-sm font-medium">
          {t("workspaces.views.reportExport.deliveryLabel")}
        </legend>
        <div
          aria-label={t("workspaces.views.reportExport.deliveryLabel")}
          className="flex gap-1"
          role="radiogroup"
        >
          {DELIVERY_MODES.map((option) => (
            <Button
              aria-checked={mode === option.mode}
              key={option.mode}
              disabled={disabled}
              disabledReason={t("common.preparing")}
              onClick={() => {
                onModeChange(option.mode);
              }}
              role="radio"
              size="sm"
              tabIndex={mode === option.mode ? 0 : -1}
              type="button"
              variant={mode === option.mode ? "secondary" : "outline"}
            >
              {t(option.labelKey)}
            </Button>
          ))}
        </div>
      </fieldset>
      <fieldset className="flex flex-col gap-1.5">
        <legend className="text-sm font-medium">
          {t("workspaces.views.reportExport.formatLabel")}
        </legend>
        <div
          aria-label={t("workspaces.views.reportExport.formatLabel")}
          className="flex gap-1"
          role="radiogroup"
        >
          {REPORT_FORMATS.map((option) => (
            <Button
              aria-checked={format === option.format}
              key={option.format}
              disabled={disabled}
              disabledReason={t("common.preparing")}
              onClick={() => {
                onChange(option.format);
              }}
              role="radio"
              size="sm"
              tabIndex={format === option.format ? 0 : -1}
              type="button"
              variant={format === option.format ? "secondary" : "outline"}
            >
              {t(option.labelKey)}
            </Button>
          ))}
        </div>
      </fieldset>
    </>
  );
};

type TemplateFieldProps = {
  disabled: boolean;
  isLoading: boolean;
  isError: boolean;
  hasTemplates: boolean;
  builtins: { key: string; name: string }[];
  stored: { id: string; name: string }[];
  value: string | null;
  selectedName: string;
  onValueChange: (value: string) => void;
};

const TemplateField = ({
  disabled,
  isLoading,
  isError,
  hasTemplates,
  builtins,
  stored,
  value,
  selectedName,
  onValueChange,
}: TemplateFieldProps) => {
  const t = useTranslations();

  if (isLoading) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("workspaces.views.reportExport.loadingTemplates")}
      </p>
    );
  }
  if (isError) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("workspaces.views.reportExport.loadTemplatesFailed")}
      </p>
    );
  }
  if (!hasTemplates || value === null) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("workspaces.views.reportExport.noTemplates")}
      </p>
    );
  }

  return (
    <Select
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) {
          onValueChange(next);
        }
      }}
      value={value}
    >
      <SelectTrigger
        aria-labelledby="report-template-label"
        className="w-full"
        size="sm"
      >
        <SelectValue placeholder={selectedName}>{selectedName}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {builtins.map((builtin) => (
          <SelectItem
            key={builtin.key}
            value={`${BUILTIN_PREFIX}${builtin.key}`}
          >
            {builtin.name}
          </SelectItem>
        ))}
        {builtins.length > 0 && stored.length > 0 && <SelectSeparator />}
        {stored.map((storedTemplate) => (
          <SelectItem
            key={storedTemplate.id}
            value={`${STORED_PREFIX}${storedTemplate.id}`}
          >
            {storedTemplate.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
};

const ReportHeader = ({ view }: Pick<ExportReportDialogProps, "view">) => {
  const t = useTranslations();
  return (
    <DialogHeader>
      <DialogTitle>{t("workspaces.views.reportExport.title")}</DialogTitle>
      <DialogDescription>
        {t("workspaces.views.reportExport.description")}
        {(view.unknownFilterCount ?? 0) > 0 && (
          <span className="mt-1 block">
            {t(
              view.unknownFilterCount === 1
                ? "workspaces.views.unknownFilterNotApplied"
                : "workspaces.views.unknownFiltersNotApplied",
            )}
          </span>
        )}
      </DialogDescription>
    </DialogHeader>
  );
};
