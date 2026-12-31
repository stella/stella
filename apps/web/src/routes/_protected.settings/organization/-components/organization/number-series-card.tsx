import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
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
import { PlusIcon } from "@stll/ui/icons";
import {
  ListEmpty,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { SettingsPanel, SettingsRow, settingsRowIds } from "@stll/ui/settings";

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
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  NumberSeriesCardShell,
  NumberSeriesRowsPending,
} from "@/routes/_protected.settings/-organization.billing.pending";
import { NumberSeriesForm } from "@/routes/_protected.settings/organization/-components/organization/number-series-form";
import { numberSeriesPatch } from "@/routes/_protected.settings/organization/-components/organization/number-series-form.logic";
import {
  NumberSeriesPreview,
  NumberSeriesRefusal,
} from "@/routes/_protected.settings/organization/-components/organization/number-series-preview";

const ISSUE_DATE_ROW_ID = "number-series-issue-date";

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
    <>
      <NumberSeriesCardShell
        action={
          <Button
            onClick={() => open({ type: "create" })}
            disabled={mutation.isPending}
            disabledReason={t("common.saving")}
            size="sm"
            variant="ghost"
          >
            <PlusIcon />
            {t("billing.numberSeries.add")}
          </Button>
        }
      >
        {query.isPending && <NumberSeriesRowsPending />}
        {query.error !== null && (
          <SettingsPanel>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <NumberSeriesRefusal error={query.error} />
              <Button
                variant="outline"
                onClick={() => detached(query.refetch(), "number-series.retry")}
              >
                {t("common.retry")}
              </Button>
            </div>
          </SettingsPanel>
        )}
        {mutation.error !== null && dialog.type === "closed" && (
          <SettingsPanel>
            <NumberSeriesRefusal error={mutation.error} />
          </SettingsPanel>
        )}
        {query.isSuccess && seriesList.length === 0 && (
          <ListEmpty>{t("billing.numberSeries.empty")}</ListEmpty>
        )}
        {seriesList.map((series) => (
          <EntityActions
            actions={[
              {
                label: t("common.edit"),
                onClick: () => open({ type: "edit", series }),
              },
              ...(series.isDefault
                ? []
                : [
                    {
                      label: t("billing.numberSeries.setDefault"),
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
                onClick: () => open({ type: "archive", series }),
              },
            ]}
            disabledReason={mutation.isPending ? t("common.saving") : undefined}
            key={series.id}
            label={t("common.actions")}
            render={<ListItem className="relative" surface="pressable" />}
          >
            <ListItemContent>
              <Button
                className="static min-w-0 justify-start after:absolute after:inset-0"
                disabled={mutation.isPending}
                disabledReason={t("common.saving")}
                onClick={() => open({ type: "edit", series })}
                variant="plain"
              >
                <ListItemTitle>
                  <BidiText>{series.name}</BidiText>
                </ListItemTitle>
              </Button>
              <ListItemDescription>
                {t(INVOICE_DOCUMENT_TYPE_LABELS[series.documentType])}
                {" · "}
                <BidiText>{series.pattern}</BidiText>
                {series.isDefault && (
                  <>
                    {" · "}
                    <span>{t("billing.numberSeries.default")}</span>
                  </>
                )}
              </ListItemDescription>
            </ListItemContent>
            <ListItemActions className="relative z-10">
              {preview.type === "open" && preview.id === series.id ? (
                <SeriesPreviewCell
                  organizationId={organizationId}
                  id={series.id}
                  date={date}
                  today={today}
                />
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setPreview({ type: "open", id: series.id })}
                >
                  {t("billing.numberSeries.preview")}
                </Button>
              )}
              <EntityActionsButton />
            </ListItemActions>
          </EntityActions>
        ))}
        {query.hasNextPage && (
          <SettingsPanel>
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
          </SettingsPanel>
        )}
        {seriesList.length > 0 && (
          <SettingsRow
            control="fill"
            description={t("billing.numberSeries.previewHelp")}
            id={ISSUE_DATE_ROW_ID}
            interaction="label"
            title={t("billing.numberSeries.issueDate")}
          >
            {today.type === "items" ? (
              <DatePickerPopover
                day="organization"
                id={settingsRowIds(ISSUE_DATE_ROW_ID).control}
                value={date}
                onChange={(next) => {
                  if (next !== null) {
                    setPickedDate(next);
                  }
                }}
                yearlessDate="nearest"
                variant="field"
              />
            ) : (
              <QueryViewFeedback view={today} />
            )}
          </SettingsRow>
        )}
      </NumberSeriesCardShell>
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
                <ArchiveSeriesFooter
                  close={close}
                  pending={mutation.isPending}
                  onConfirm={() =>
                    detached(
                      run({ type: "archive", id: dialog.series.id }),
                      "number-series.archive",
                    )
                  }
                />
              </>
            ) : (
              <NumberSeriesForm
                key={dialog.type === "edit" ? dialog.series.id : "new"}
                organizationId={organizationId}
                {...(dialog.type === "edit" ? { series: dialog.series } : {})}
                pending={mutation.isPending}
                onCancel={close}
                onSubmit={save}
              />
            )}
          </DialogPopup>
        )}
      </Dialog>
    </>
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

const ArchiveSeriesFooter = ({
  close,
  pending,
  onConfirm,
}: {
  close: () => void;
  pending: boolean;
  onConfirm: () => void;
}) => {
  const t = useTranslations();
  return (
    <DialogFooter>
      <DecisionBar
        footer
        cancel={
          <Button
            variant="outline"
            disabled={pending}
            disabledReason={t("common.archiving")}
            onClick={close}
          >
            {t("common.cancel")}
          </Button>
        }
        main={
          <Button
            variant="destructive"
            disabled={pending}
            disabledReason={t("common.archiving")}
            onClick={onConfirm}
          >
            {t("common.archive")}
          </Button>
        }
      />
    </DialogFooter>
  );
};
