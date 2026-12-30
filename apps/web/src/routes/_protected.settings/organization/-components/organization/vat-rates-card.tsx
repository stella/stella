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
import { PlusIcon } from "@stll/ui/icons";
import {
  ListEmpty,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { SettingsPanel } from "@stll/ui/settings";

import { OrganizationTodayGate } from "@/components/organization-today-gate";
import { usePermissions } from "@/hooks/use-permissions";
import { useTimeBillingPreviewEnabled } from "@/hooks/use-time-billing-preview";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { useOrganizationToday } from "@/lib/organization/organization-today";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import {
  sendVatRateCommand,
  vatRatesOptions,
} from "@/lib/organization/vat-rates";
import type {
  VatRate,
  VatRateCommand,
  VatRateInput,
} from "@/lib/organization/vat-rates";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  VatRateRowsPending,
  VatRatesCardShell,
} from "@/routes/_protected.settings/-organization.billing.pending";
import {
  VatRatePercentage,
  VatRatePeriod,
  VatRateRefusal,
} from "@/routes/_protected.settings/organization/-components/organization/vat-rate-display";
import { VatRateForm } from "@/routes/_protected.settings/organization/-components/organization/vat-rate-form";
import { vatRatePatch } from "@/routes/_protected.settings/organization/-components/organization/vat-rate-form.logic";
import { presetResultWhenCommandStarts } from "@/routes/_protected.settings/organization/-components/organization/vat-rates-card.logic";

type VatRatePresetCountry = Extract<
  VatRateCommand,
  { type: "applyPreset" }
>["country"];

const VAT_RATE_PRESETS = [
  { country: "CZ", label: "billing.vatRates.addCzechia" },
  { country: "SK", label: "billing.vatRates.addSlovakia" },
] as const satisfies readonly {
  country: VatRatePresetCountry;
  label: TranslationKey;
}[];

type RateDialog =
  | { type: "closed" }
  | { type: "create" }
  | { type: "edit"; rate: VatRate }
  | { type: "archive"; rate: VatRate };

export const VatRatesCard = () => {
  const preview = useTimeBillingPreviewEnabled();
  const canUpdate = usePermissions({ organizationSettings: ["update"] });
  const user = useAuthenticatedUser();
  if (!preview || !canUpdate) {
    return null;
  }
  return (
    <VatRatesCardBody
      key={user.activeOrganizationId}
      organizationId={user.activeOrganizationId}
    />
  );
};

const VatRatesCardBody = ({ organizationId }: { organizationId: string }) => {
  const t = useTranslations();
  const query = useInfiniteQuery(vatRatesOptions(organizationId));
  const [dialog, setDialog] = useState<RateDialog>({ type: "closed" });
  const [presetResult, setPresetResult] = useState<{
    added: number;
    skipped: number;
  } | null>(null);
  const queryClient = useQueryClient();
  const saveVatRate = resourceMutation({
    mutation: "changeVatRates",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendVatRateCommand,
  });
  const mutation = useSettingsMutation({
    exceptionScope: (command) => ({
      type: "handler",
      handlerId: `settings.vat-rate.${command.type}`,
    }),
    mutationFn: saveVatRate,
    saveOrder: SETTINGS_SAVE_ORDER.vatRates(organizationId),
  });
  const rates =
    query.data === undefined
      ? []
      : query.data.pages.flatMap((page) => page.items);
  const today = useOrganizationToday();
  const close = () => {
    if (!mutation.isPending) {
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const run = async (command: VatRateCommand) => {
    if (mutation.isPending) {
      return;
    }
    setPresetResult((current) =>
      presetResultWhenCommandStarts(command, current),
    );
    const result = await Result.tryPromise(async () =>
      mutation.mutateAsync(command),
    );
    if (Result.isOk(result)) {
      if (command.type === "applyPreset" && "added" in result.value) {
        setPresetResult(result.value);
      }
      setDialog({ type: "closed" });
      mutation.reset();
    }
  };
  const save = async (values: VatRateInput) => {
    switch (dialog.type) {
      case "create":
        await run({ type: "create", values });
        return;
      case "edit":
        await run({
          type: "update",
          id: dialog.rate.id,
          values: vatRatePatch({ original: dialog.rate, next: values }),
        });
        return;
      case "closed":
      case "archive":
        return;
    }
  };
  const open = (next: RateDialog) => {
    mutation.reset();
    setDialog(next);
  };

  const addPreset = async (country: VatRatePresetCountry) =>
    await run({ type: "applyPreset", country });

  return (
    <>
      <VatRatesCardShell
        action={
          <Menu>
            <MenuTrigger
              render={
                <Button
                  disabled={mutation.isPending}
                  disabledReason={t("common.saving")}
                  size="sm"
                  variant="ghost"
                />
              }
            >
              <PlusIcon />
              {t("billing.vatRates.add")}
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => open({ type: "create" })}>
                {t("billing.vatRates.add")}
              </MenuItem>
              <MenuSeparator />
              {VAT_RATE_PRESETS.map(({ country, label }) => (
                <MenuItem
                  key={country}
                  onClick={() =>
                    detached(addPreset(country), "vat-rates.add-preset")
                  }
                >
                  {t(label)}
                </MenuItem>
              ))}
            </MenuPopup>
          </Menu>
        }
      >
        {query.isPending && <VatRateRowsPending />}
        {presetResult !== null && (
          <SettingsPanel>
            <p className="text-muted-foreground text-sm" role="status">
              {t("billing.vatRates.presetResult", presetResult)}
            </p>
          </SettingsPanel>
        )}
        {query.error !== null && (
          <SettingsPanel>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <VatRateRefusal error={query.error} />
              <Button
                variant="outline"
                onClick={() => detached(query.refetch(), "vat-rates.retry")}
              >
                {t("common.retry")}
              </Button>
            </div>
          </SettingsPanel>
        )}
        {mutation.error !== null && dialog.type === "closed" && (
          <SettingsPanel>
            <VatRateRefusal error={mutation.error} />
          </SettingsPanel>
        )}
        {query.isSuccess && rates.length === 0 && (
          <ListEmpty className="flex-wrap justify-between">
            {t("billing.vatRates.empty")}
            <span className="flex flex-wrap gap-2">
              {VAT_RATE_PRESETS.map(({ country, label }) => (
                <Button
                  disabled={mutation.isPending}
                  disabledReason={t("common.saving")}
                  key={country}
                  onClick={() =>
                    detached(addPreset(country), "vat-rates.start-with-preset")
                  }
                  size="sm"
                  variant="outline"
                >
                  {t(label)}
                </Button>
              ))}
            </span>
          </ListEmpty>
        )}
        {rates.map((rate) => (
          <EntityActions
            actions={[
              {
                label: t("common.edit"),
                onClick: () => open({ type: "edit", rate }),
              },
              {
                label: t("common.archive"),
                onClick: () => open({ type: "archive", rate }),
                separatorBefore: true,
                variant: "destructive",
              },
            ]}
            disabledReason={mutation.isPending ? t("common.saving") : undefined}
            key={rate.id}
            label={t("common.actions")}
            render={<ListItem className="relative" surface="pressable" />}
          >
            <ListItemContent>
              <Button
                className="static min-w-0 justify-start after:absolute after:inset-0"
                disabled={mutation.isPending}
                disabledReason={t("common.saving")}
                onClick={() => open({ type: "edit", rate })}
                variant="plain"
              >
                <ListItemTitle>
                  <BidiText>{rate.name}</BidiText>
                </ListItemTitle>
              </Button>
              <ListItemDescription>
                {today.type === "items" && (
                  <VatRatePeriod date={today.items} rate={rate} />
                )}
              </ListItemDescription>
            </ListItemContent>
            <ListItemActions className="relative z-10">
              <span className="text-sm font-medium">
                <VatRatePercentage rateBps={rate.rateBps} />
              </span>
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
                detached(query.fetchNextPage(), "vat-rates.load-more")
              }
            >
              {t("common.loadMore")}
            </Button>
          </SettingsPanel>
        )}
      </VatRatesCardShell>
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
                {dialog.type === "create" && t("billing.vatRates.add")}
                {dialog.type === "archive" && t("common.archive")}
                {dialog.type === "edit" && t("billing.vatRates.edit")}
              </DialogTitle>
            </DialogHeader>
            {mutation.error !== null && (
              <DialogPanel>
                <VatRateRefusal error={mutation.error} />
              </DialogPanel>
            )}
            {dialog.type === "archive" ? (
              <>
                <DialogPanel className="flex flex-col gap-4">
                  <p className="text-sm">
                    {t("billing.vatRates.archiveConfirm")}
                  </p>
                  <BidiText>{dialog.rate.name}</BidiText>
                </DialogPanel>
                <DialogFooter>
                  <DecisionBar
                    footer
                    cancel={
                      <Button
                        variant="outline"
                        disabled={mutation.isPending}
                        disabledReason={t("common.archiving")}
                        onClick={close}
                      >
                        {t("common.cancel")}
                      </Button>
                    }
                    main={
                      <Button
                        variant="destructive"
                        disabled={mutation.isPending}
                        disabledReason={t("common.archiving")}
                        onClick={() =>
                          detached(
                            run({ type: "archive", id: dialog.rate.id }),
                            "vat-rates.archive",
                          )
                        }
                      >
                        {t("common.archive")}
                      </Button>
                    }
                  />
                </DialogFooter>
              </>
            ) : (
              <VatRateEditor
                dialog={dialog}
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

type VatRateEditorProps = Omit<
  Parameters<typeof VatRateForm>[0],
  "initial" | "today"
> & {
  dialog: Extract<RateDialog, { type: "create" | "edit" }>;
};

const VatRateEditor = ({ dialog, ...form }: VatRateEditorProps) => (
  <OrganizationTodayGate>
    {(today) => (
      <VatRateForm
        key={dialog.type === "edit" ? dialog.rate.id : dialog.type}
        {...form}
        initial={dialog}
        today={today}
      />
    )}
  </OrganizationTodayGate>
);
