import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { Label } from "@stll/ui/label";

import { INVOICE_DOCUMENT_TYPE_LABELS } from "@/components/billing/invoice-document-type";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import {
  numberSeriesOptions,
  sendNumberSeriesCommand,
} from "@/lib/organization/number-series";
import type {
  NumberSeries,
  NumberSeriesCommand,
  NumberSeriesInput,
} from "@/lib/organization/number-series";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  NUMBER_SERIES_COLUMNS,
  NumberSeriesCardShell,
} from "@/routes/_protected.settings/-organization.number-series.pending";
import { NumberSeriesForm } from "@/routes/_protected.settings/organization/-components/organization/number-series-form";
import { numberSeriesPatch } from "@/routes/_protected.settings/organization/-components/organization/number-series-form.logic";
import {
  NumberSeriesPreview,
  NumberSeriesRefusal,
} from "@/routes/_protected.settings/organization/-components/organization/number-series-preview";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

import {
  BillingSettingsRowCells,
  BillingSettingsRowElement,
  BillingSettingsTable,
} from "./billing-settings-table.pending";

type SeriesDialog =
  | { type: "closed" }
  | { type: "create" }
  | { type: "edit"; series: NumberSeries }
  | { type: "archive"; series: NumberSeries };

export const NumberSeriesCard = () => {
  const preview = useTimeBillingPreviewEnabled();
  const canUpdate = usePermissions({ organizationSettings: ["update"] });
  const user = useAuthenticatedUser();
  if (!preview || !canUpdate) {
    return null;
  }
  return (
    <NumberSeriesCardBody
      key={user.activeOrganizationId}
      organizationId={user.activeOrganizationId}
    />
  );
};

const NumberSeriesCardBody = ({
  organizationId,
}: {
  organizationId: string;
}) => {
  const t = useTranslations();
  const query = useInfiniteQuery(numberSeriesOptions(organizationId));
  const [dialog, setDialog] = useState<SeriesDialog>({ type: "closed" });
  const today = useOrganizationToday();
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  // Follows the organization's day until another one is picked.
  const date = pickedDate ?? (today.type === "items" ? today.items : null);
  const [preview, setPreview] = useState<
    { type: "closed" } | { type: "open"; id: string }
  >({ type: "closed" });
  const queryClient = useQueryClient();
  const saveNumberSeries = resourceMutation({
    mutation: "changeNumberSeries",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendNumberSeriesCommand,
  });
  const mutation = useSettingsMutation({
    exceptionScope: (command) => ({
      type: "handler",
      handlerId: `settings.number-series.${command.type}`,
    }),
    mutationFn: saveNumberSeries,
    saveOrder: SETTINGS_SAVE_ORDER.numberSeries(organizationId),
  });
  const seriesList =
    query.data === undefined
      ? []
      : query.data.pages.flatMap((page) => page.items);
  const close = () => {
    if (!mutation.isPending) {
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const run = async (command: NumberSeriesCommand) => {
    if (mutation.isPending) {
      return;
    }
    const result = await Result.tryPromise(async () =>
      mutation.mutateAsync(command),
    );
    if (Result.isOk(result)) {
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const save = async (values: NumberSeriesInput) => {
    switch (dialog.type) {
      case "create":
        await run({ type: "create", values });
        return;
      case "edit":
        await run({
          type: "update",
          id: dialog.series.id,
          values: numberSeriesPatch({ original: dialog.series, next: values }),
        });
        return;
      case "closed":
      case "archive":
        return;
    }
  };
  const open = (next: SeriesDialog) => {
    mutation.reset();
    setDialog(next);
  };

  return (
    <NumberSeriesCardShell
      action={
        <Button
          onClick={() => open({ type: "create" })}
          disabled={mutation.isPending}
          disabledReason={t("common.saving")}
        >
          {t("billing.numberSeries.add")}
        </Button>
      }
      dateField={
        <>
          <Label htmlFor="number-series-issue-date">
            {t("billing.numberSeries.issueDate")}
          </Label>
          {today.type === "items" ? (
            <DatePickerPopover
              getToday={() => today.items}
              id="number-series-issue-date"
              value={date}
              onChange={(next) => {
                if (next !== null) {
                  setPickedDate(next);
                }
              }}
            />
          ) : (
            <QueryViewFeedback view={today} />
          )}
        </>
      }
    >
      {query.error !== null && (
        <div className="flex items-center justify-between gap-2">
          <NumberSeriesRefusal error={query.error} />
          <Button
            variant="outline"
            onClick={() => detached(query.refetch(), "number-series.retry")}
          >
            {t("common.retry")}
          </Button>
        </div>
      )}
      {mutation.error !== null && dialog.type === "closed" && (
        <NumberSeriesRefusal error={mutation.error} />
      )}
      {query.isSuccess && seriesList.length === 0 && (
        <p className="text-muted-foreground text-sm">
          {t("billing.numberSeries.empty")}
        </p>
      )}
      {(query.isPending || seriesList.length > 0) && (
        <BillingSettingsTable
          columns={NUMBER_SERIES_COLUMNS}
          rows={
            query.isPending
              ? { type: "pending" }
              : {
                  type: "loaded",
                  children: seriesList.map((series) => {
                    const rowActions: readonly EntityAction[] = [
                      {
                        label: t("common.edit"),
                        disabled: mutation.isPending,
                        onClick: () => open({ type: "edit", series }),
                      },
                      ...(series.isDefault
                        ? []
                        : [
                            {
                              label: t("billing.numberSeries.setDefault"),
                              disabled: mutation.isPending,
                              onClick: () =>
                                detached(
                                  run({ type: "default", id: series.id }),
                                  "number-series.default",
                                ),
                            } satisfies EntityAction,
                          ]),
                      {
                        label: t("common.archive"),
                        variant: "destructive",
                        separatorBefore: true,
                        disabled: mutation.isPending,
                        onClick: () => open({ type: "archive", series }),
                      },
                    ];
                    return (
                      <EntityActions
                        key={series.id}
                        actions={rowActions}
                        label={t("common.actions")}
                        render={<BillingSettingsRowElement />}
                      >
                        <BillingSettingsRowCells
                          columns={NUMBER_SERIES_COLUMNS}
                          cells={{
                            name: (
                              <>
                                <BidiText>{series.name}</BidiText>
                                {series.isDefault && (
                                  <p className="text-muted-foreground text-xs">
                                    {t("billing.numberSeries.default")}
                                  </p>
                                )}
                              </>
                            ),
                            documentType: t(
                              INVOICE_DOCUMENT_TYPE_LABELS[series.documentType],
                            ),
                            pattern: <BidiText>{series.pattern}</BidiText>,
                            preview:
                              preview.type === "open" &&
                              preview.id === series.id ? (
                                <SeriesPreviewCell
                                  organizationId={organizationId}
                                  id={series.id}
                                  date={date}
                                  today={today}
                                />
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  onClick={() =>
                                    setPreview({ type: "open", id: series.id })
                                  }
                                >
                                  {t("billing.numberSeries.preview")}
                                </Button>
                              ),
                            actions: <EntityActionsButton />,
                          }}
                        />
                      </EntityActions>
                    );
                  }),
                }
          }
        />
      )}
      {query.hasNextPage && (
        <Button
          variant="outline"
          disabled={query.isFetchingNextPage}
          disabledReason={t("common.loading")}
          onClick={() =>
            detached(query.fetchNextPage(), "number-series.load-more")
          }
        >
          {t("common.loadMore")}
        </Button>
      )}
      <Dialog
        open={dialog.type !== "closed"}
        onOpenChange={(isOpen) => {
          if (!isOpen) {
            close();
          }
        }}
      >
        {dialog.type !== "closed" && (
          <DialogPopup className="max-w-xl">
            <DialogHeader>
              <DialogTitle>
                {dialog.type === "create" && t("billing.numberSeries.add")}
                {dialog.type === "edit" && t("billing.numberSeries.edit")}
                {dialog.type === "archive" && t("common.archive")}
              </DialogTitle>
            </DialogHeader>
            {mutation.error !== null && (
              <DialogPanel>
                <NumberSeriesRefusal error={mutation.error} />
              </DialogPanel>
            )}
            {dialog.type === "archive" ? (
              <>
                <DialogPanel className="flex flex-col gap-4">
                  <p className="text-sm">
                    {t("billing.numberSeries.archiveConfirm")}
                  </p>
                  <BidiText>{dialog.series.name}</BidiText>
                </DialogPanel>
                <DialogFooter>
                  <Button
                    variant="outline"
                    disabled={mutation.isPending}
                    disabledReason={t("common.archiving")}
                    onClick={close}
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    variant="destructive"
                    disabled={mutation.isPending}
                    disabledReason={t("common.archiving")}
                    onClick={() =>
                      detached(
                        run({ type: "archive", id: dialog.series.id }),
                        "number-series.archive",
                      )
                    }
                  >
                    {t("common.archive")}
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <NumberSeriesForm
                key={dialog.type === "edit" ? dialog.series.id : "new"}
                {...(dialog.type === "edit" ? { series: dialog.series } : {})}
                pending={mutation.isPending}
                onCancel={close}
                onSubmit={save}
              />
            )}
          </DialogPopup>
        )}
      </Dialog>
    </NumberSeriesCardShell>
  );
};

type SeriesPreviewCellProps = {
  organizationId: string;
  id: string;
  date: string | null;
  today: ReturnType<typeof useOrganizationToday>;
};

/** Without a picked date, the preview waits for the organization's day. */
const SeriesPreviewCell = ({
  date,
  today,
  ...series
}: SeriesPreviewCellProps) =>
  date === null ? (
    <QueryViewFeedback view={today} />
  ) : (
    <NumberSeriesPreview {...series} date={date} />
  );
