import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SETTLEMENT_ACCOUNT_SCHEMES,
  US_BANK_ACCOUNT_TYPES,
} from "@stll/api-contract/billing";
import type {
  SettlementAccountScheme,
  UsBankAccountType,
} from "@stll/api-contract/billing";
import {
  czSkDomesticToIban,
  formatSettlementAccountSummary,
  normalizeCzSkCountry,
  normalizeIban,
} from "@stll/invoicing";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DialogFormState } from "@stll/ui/dialog";
import { EntityActions, EntityActionsButton } from "@stll/ui/entity-actions";
import type { EntityAction } from "@stll/ui/entity-actions";
import { Field, FieldLabel } from "@stll/ui/field";
import { Heading } from "@stll/ui/heading";
import { PlusIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  List,
  ListEmpty,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemTitle,
} from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";
import {
  sendSettlementAccountCommand,
  settlementAccountCoordinatesOf,
  settlementAccountsOptions,
} from "@/lib/organization/seller-profiles";
import type {
  SettlementAccount,
  SettlementAccountCommand,
  SettlementAccountCreateInput,
  SettlementAccountPatch,
} from "@/lib/organization/seller-profiles";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SellerProfileRefusal } from "@/routes/_protected.settings/organization/-components/organization/seller-profile-refusal";

const SCHEME_LABELS = {
  iban: "common.anonymizationLabels.iban",
  uk_domestic: "billing.settlementAccounts.schemes.ukDomestic",
  us_domestic: "billing.settlementAccounts.schemes.usDomestic",
} as const satisfies Record<SettlementAccountScheme, TranslationKey>;

const US_ACCOUNT_TYPE_LABELS = {
  checking: "billing.settlementAccounts.usAccountTypes.checking",
  savings: "billing.settlementAccounts.usAccountTypes.savings",
} as const satisfies Record<UsBankAccountType, TranslationKey>;

type AccountFormDraft = {
  scheme: SettlementAccountScheme;
  label: string;
  currency: string;
  bankName: string;
  iban: string;
  bic: string;
  accountNumber: string;
  sortCode: string;
  routingNumber: string;
  accountType: UsBankAccountType;
};

const initialDraft = (mode: SettlementAccountFormMode): AccountFormDraft => {
  if (mode.type === "edit") {
    const { account } = mode;
    return {
      scheme: account.scheme,
      label: account.label,
      currency: account.currency,
      bankName: account.bankName ?? "",
      iban: account.iban ?? "",
      bic: account.bic ?? "",
      accountNumber: account.accountNumber ?? "",
      sortCode: account.sortCode ?? "",
      routingNumber: account.routingNumber ?? "",
      accountType: account.accountType ?? "checking",
    };
  }
  return {
    scheme: "iban",
    label: "",
    currency: mode.defaultCurrency,
    bankName: "",
    iban: "",
    bic: "",
    accountNumber: "",
    sortCode: "",
    routingNumber: "",
    accountType: "checking",
  };
};

const isDraftDirty = (
  draft: AccountFormDraft,
  baseline: AccountFormDraft,
): boolean =>
  draft.label.trim() !== baseline.label.trim() ||
  draft.bankName.trim() !== baseline.bankName.trim() ||
  draft.iban.trim() !== baseline.iban.trim() ||
  draft.bic.trim() !== baseline.bic.trim() ||
  draft.accountNumber.trim() !== baseline.accountNumber.trim() ||
  draft.sortCode.trim() !== baseline.sortCode.trim() ||
  draft.routingNumber.trim() !== baseline.routingNumber.trim() ||
  draft.accountType !== baseline.accountType;

const resolveCzSkDerivedIban = (
  draft: AccountFormDraft,
  sellerCountry: string | null | undefined,
): { iban: string; accountNumber: string } | null => {
  if (draft.scheme !== "iban") {
    return null;
  }
  const country = normalizeCzSkCountry(sellerCountry);
  if (country === null) {
    return null;
  }
  const trimmedIban = draft.iban.trim();
  const trimmedAccount = draft.accountNumber.trim();
  if (trimmedIban !== "" && normalizeIban(trimmedIban) === null) {
    const fromIban = czSkDomesticToIban(trimmedIban, country);
    if (fromIban.isOk()) {
      return {
        iban: fromIban.value,
        accountNumber: trimmedAccount || trimmedIban.replaceAll(/\s/gu, ""),
      };
    }
  }
  if (trimmedIban === "" && trimmedAccount !== "") {
    const fromAccount = czSkDomesticToIban(trimmedAccount, country);
    if (fromAccount.isOk()) {
      return {
        iban: fromAccount.value,
        accountNumber: trimmedAccount.replaceAll(/\s/gu, ""),
      };
    }
  }
  return null;
};

const buildCreateAccountInput = (
  draft: AccountFormDraft,
  sellerCountry: string | null | undefined,
): SettlementAccountCreateInput => {
  const label = draft.label.trim();
  const currency = draft.currency.trim().toUpperCase();
  const bankName = draft.bankName.trim();
  const bic = draft.bic.trim();
  const optional = {
    ...(bic ? { bic } : {}),
    ...(bankName ? { bankName } : {}),
  };
  switch (draft.scheme) {
    case "iban": {
      const derived = resolveCzSkDerivedIban(draft, sellerCountry);
      const iban = derived?.iban ?? draft.iban.trim();
      const accountNumber =
        derived?.accountNumber ?? draft.accountNumber.trim();
      return {
        scheme: "iban",
        label,
        currency,
        ...(iban ? { iban } : {}),
        ...optional,
        ...(accountNumber ? { accountNumber } : {}),
      };
    }
    case "uk_domestic":
      return {
        scheme: "uk_domestic",
        label,
        currency,
        sortCode: draft.sortCode.trim(),
        accountNumber: draft.accountNumber.trim(),
        ...optional,
      };
    case "us_domestic":
      return {
        scheme: "us_domestic",
        label,
        currency,
        routingNumber: draft.routingNumber.trim(),
        accountNumber: draft.accountNumber.trim(),
        accountType: draft.accountType,
        ...optional,
      };
    default: {
      draft.scheme satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

const buildUpdateAccountPatch = (
  draft: AccountFormDraft,
  sellerCountry: string | null | undefined,
): SettlementAccountPatch => {
  const shared = {
    label: draft.label.trim(),
    bankName: draft.bankName.trim() || null,
    bic: draft.bic.trim() || null,
  };
  switch (draft.scheme) {
    case "iban": {
      const derived = resolveCzSkDerivedIban(draft, sellerCountry);
      const iban = derived?.iban ?? draft.iban.trim();
      const accountNumber =
        derived?.accountNumber ?? (draft.accountNumber.trim() || null);
      return {
        ...shared,
        iban,
        accountNumber,
      };
    }
    case "uk_domestic":
      return {
        ...shared,
        sortCode: draft.sortCode.trim(),
        accountNumber: draft.accountNumber.trim(),
      };
    case "us_domestic":
      return {
        ...shared,
        routingNumber: draft.routingNumber.trim(),
        accountNumber: draft.accountNumber.trim(),
        accountType: draft.accountType,
      };
    default: {
      draft.scheme satisfies never;
      return panic("Unknown settlement account scheme");
    }
  }
};

const SchemeCoordinateFields = ({
  draft,
  sellerCountry,
  busy,
  onChange,
}: {
  draft: AccountFormDraft;
  sellerCountry: string | null | undefined;
  busy: boolean;
  onChange: (patch: Partial<AccountFormDraft>) => void;
}) => {
  const t = useTranslations();
  if (draft.scheme === "iban") {
    const isCzSk = normalizeCzSkCountry(sellerCountry) !== null;
    const derived = resolveCzSkDerivedIban(draft, sellerCountry);
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("common.anonymizationLabels.iban")}</FieldLabel>
          <Input
            dir="ltr"
            disabled={busy}
            onChange={(e) => onChange({ iban: e.target.value })}
            value={draft.iban}
          />
        </Field>
        <Field>
          <FieldLabel>{t("billing.sellerProfiles.bic")}</FieldLabel>
          <Input
            dir="ltr"
            disabled={busy}
            onChange={(e) => onChange({ bic: e.target.value })}
            value={draft.bic}
          />
        </Field>
        <Field className="sm:col-span-2">
          <FieldLabel>
            {t("common.anonymizationLabels.bankAccountNumber")}
          </FieldLabel>
          <Input
            dir="ltr"
            disabled={busy}
            onChange={(e) => onChange({ accountNumber: e.target.value })}
            placeholder={isCzSk ? "19-2000145399/0800" : undefined}
            value={draft.accountNumber}
          />
          {derived !== null ? (
            <p className="text-muted-foreground text-xs" role="status">
              {t("billing.settlementAccounts.derivedIban", {
                iban: formatSettlementAccountSummary({
                  scheme: "iban",
                  iban: derived.iban,
                }),
              })}
            </p>
          ) : (
            isCzSk && (
              <p className="text-muted-foreground text-xs">
                {t("billing.settlementAccounts.czSkDomesticHint")}
              </p>
            )
          )}
        </Field>
      </div>
    );
  }
  if (draft.scheme === "uk_domestic") {
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("billing.settlementAccounts.sortCode")}</FieldLabel>
          <Input
            dir="ltr"
            disabled={busy}
            onChange={(e) => onChange({ sortCode: e.target.value })}
            value={draft.sortCode}
          />
        </Field>
        <Field>
          <FieldLabel>
            {t("common.anonymizationLabels.bankAccountNumber")}
          </FieldLabel>
          <Input
            dir="ltr"
            disabled={busy}
            onChange={(e) => onChange({ accountNumber: e.target.value })}
            value={draft.accountNumber}
          />
        </Field>
      </div>
    );
  }
  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
      <Field>
        <FieldLabel>{t("billing.settlementAccounts.routingNumber")}</FieldLabel>
        <Input
          dir="ltr"
          disabled={busy}
          onChange={(e) => onChange({ routingNumber: e.target.value })}
          value={draft.routingNumber}
        />
      </Field>
      <Field>
        <FieldLabel>
          {t("common.anonymizationLabels.bankAccountNumber")}
        </FieldLabel>
        <Input
          dir="ltr"
          disabled={busy}
          onChange={(e) => onChange({ accountNumber: e.target.value })}
          value={draft.accountNumber}
        />
      </Field>
      <Field>
        <FieldLabel>{t("billing.settlementAccounts.accountType")}</FieldLabel>
        <Select
          disabled={busy}
          onValueChange={(value) => {
            if (value !== null) {
              onChange({ accountType: value });
            }
          }}
          value={draft.accountType}
        >
          <SelectTrigger>
            <SelectValue>
              {t(US_ACCOUNT_TYPE_LABELS[draft.accountType])}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {US_BANK_ACCOUNT_TYPES.map((option) => (
              <SelectItem key={option} value={option}>
                {t(US_ACCOUNT_TYPE_LABELS[option])}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </Field>
    </div>
  );
};

type SettlementAccountFormMode =
  | {
      type: "create";
      defaultCurrency: string;
      onSubmit: (values: SettlementAccountCreateInput) => void;
    }
  | {
      type: "edit";
      account: SettlementAccount;
      onSubmit: (values: SettlementAccountPatch) => void;
    };

type SettlementAccountFormProps = {
  mode: SettlementAccountFormMode;
  sellerCountry?: string | null | undefined;
  busy: boolean;
  onCancel: () => void;
};

const SettlementAccountForm = ({
  mode,
  sellerCountry,
  busy,
  onCancel,
}: SettlementAccountFormProps) => {
  const t = useTranslations();
  const [baseline] = useState(() => initialDraft(mode));
  const [draft, setDraft] = useState(baseline);
  const updateDraft = (patch: Partial<AccountFormDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch }));
  const isEdit = mode.type === "edit";

  const handleSave = () => {
    if (mode.type === "edit") {
      mode.onSubmit(buildUpdateAccountPatch(draft, sellerCountry));
      return;
    }
    mode.onSubmit(buildCreateAccountInput(draft, sellerCountry));
  };

  return (
    <div className="border-border flex flex-col gap-3 rounded-lg border p-3">
      <DialogFormState dirty={isDraftDirty(draft, baseline)} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("billing.settlementAccounts.label")}</FieldLabel>
          <Input
            disabled={busy}
            onChange={(e) => updateDraft({ label: e.target.value })}
            value={draft.label}
          />
        </Field>
        <Field>
          <FieldLabel>{t("common.currency")}</FieldLabel>
          <Input
            disabled={busy || isEdit}
            onChange={(e) =>
              updateDraft({ currency: e.target.value.toUpperCase() })
            }
            value={draft.currency}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("billing.settlementAccounts.scheme")}</FieldLabel>
          <Select
            disabled={busy || isEdit}
            onValueChange={(value) => {
              if (value !== null) {
                updateDraft({ scheme: value });
              }
            }}
            value={draft.scheme}
          >
            <SelectTrigger>
              <SelectValue>{t(SCHEME_LABELS[draft.scheme])}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {SETTLEMENT_ACCOUNT_SCHEMES.map((option) => (
                <SelectItem key={option} value={option}>
                  {t(SCHEME_LABELS[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </Field>
        <Field>
          <FieldLabel>{t("contacts.fields.bankAccountBankName")}</FieldLabel>
          <Input
            disabled={busy}
            onChange={(e) => updateDraft({ bankName: e.target.value })}
            value={draft.bankName}
          />
        </Field>
      </div>

      <SchemeCoordinateFields
        busy={busy}
        draft={draft}
        onChange={updateDraft}
        sellerCountry={sellerCountry}
      />

      <div className="flex justify-end gap-2">
        <Button
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={onCancel}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("common.cancel")}
        </Button>
        <Button
          disabled={busy || draft.label.trim() === ""}
          disabledReason={busy ? t("common.saving") : undefined}
          onClick={handleSave}
          size="sm"
          type="button"
        >
          {t("common.save")}
        </Button>
      </div>
    </div>
  );
};

type SettlementAccountsSectionProps = {
  organizationId: string;
  sellerProfileId: string;
  defaultCurrency: string;
  sellerCountry?: string | null | undefined;
};

type AccountFormState =
  | { type: "closed" }
  | { type: "create" }
  | { type: "edit"; account: SettlementAccount };

export const SettlementAccountsSection = ({
  organizationId,
  sellerProfileId,
  defaultCurrency,
  sellerCountry,
}: SettlementAccountsSectionProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const query = useInfiniteQuery(
    settlementAccountsOptions({ organizationId, sellerProfileId }),
  );
  const [formState, setFormState] = useState<AccountFormState>({
    type: "closed",
  });
  const [error, setError] = useState<unknown>(null);

  const mutateAccount = resourceMutation({
    mutation: "changeSettlementAccount",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendSettlementAccountCommand,
  });
  const mutation = useSettingsMutation({
    exceptionScope: (command) => ({
      type: "handler",
      handlerId: `settings.settlement-account.${command.type}`,
    }),
    mutationFn: mutateAccount,
    saveOrder: SETTINGS_SAVE_ORDER.sellerProfiles(organizationId),
  });
  const busy = mutation.isPending;

  const runCommand = async (command: SettlementAccountCommand) => {
    if (busy) {
      return;
    }
    setError(null);
    const result = await Result.tryPromise(async () =>
      mutation.mutateAsync(command),
    );
    if (result.isErr()) {
      setError(result.error);
      return;
    }
    if (command.type === "create" || command.type === "update") {
      setFormState({ type: "closed" });
    }
  };

  const accounts =
    query.data === undefined
      ? []
      : query.data.pages.flatMap((page) => page.items);

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <Heading level={4} variant="label">
          {t("contacts.fields.bankAccounts")}
        </Heading>
        {formState.type === "closed" && (
          <Button
            disabled={busy}
            disabledReason={t("common.saving")}
            onClick={() => {
              setError(null);
              setFormState({ type: "create" });
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            <PlusIcon />
            {t("contacts.billing.addBankAccount")}
          </Button>
        )}
      </div>

      {query.isError && <SellerProfileRefusal error={query.error} />}
      {error !== null && <SellerProfileRefusal error={error} />}

      {query.isPending && <ListItemSkeleton index={0} />}

      {query.isSuccess &&
      accounts.length === 0 &&
      formState.type === "closed" ? (
        <ListEmpty>{t("billing.settlementAccounts.empty")}</ListEmpty>
      ) : (
        accounts.length > 0 && (
          <List>
            {accounts.map((account) => {
              const actions: readonly EntityAction[] = [
                {
                  label: t("common.edit"),
                  onClick: () => {
                    setError(null);
                    setFormState({ type: "edit", account });
                  },
                },
                ...(account.isDefault
                  ? []
                  : [
                      {
                        label: t("billing.settlementAccounts.setDefault"),
                        onClick: () =>
                          detached(
                            runCommand({
                              type: "default",
                              sellerProfileId,
                              id: account.id,
                            }),
                            "settlement-accounts.default",
                          ),
                      },
                    ]),
                {
                  label: t("common.archive"),
                  onClick: () =>
                    detached(
                      runCommand({
                        type: "archive",
                        sellerProfileId,
                        id: account.id,
                      }),
                      "settlement-accounts.archive",
                    ),
                },
              ];
              return (
                <EntityActions
                  actions={actions}
                  disabledReason={busy ? t("common.saving") : undefined}
                  key={account.id}
                  label={t("common.actions")}
                  render={<ListItem />}
                >
                  <ListItemContent>
                    <ListItemTitle>
                      <BidiText>{account.label}</BidiText>
                    </ListItemTitle>
                    <ListItemDescription>
                      <BidiText>{account.currency}</BidiText>
                      {" · "}
                      <BidiText>
                        {formatSettlementAccountSummary(
                          settlementAccountCoordinatesOf(account),
                        )}
                      </BidiText>
                      {account.isDefault && (
                        <> · {t("styleSets.defaultBadge")}</>
                      )}
                    </ListItemDescription>
                  </ListItemContent>
                  <ListItemActions>
                    <EntityActionsButton />
                  </ListItemActions>
                </EntityActions>
              );
            })}
          </List>
        )
      )}

      {query.hasNextPage && (
        <div>
          <Button
            disabled={query.isFetchingNextPage}
            disabledReason={t("common.loading")}
            onClick={() =>
              detached(query.fetchNextPage(), "settlement-accounts.load-more")
            }
            size="sm"
            type="button"
            variant="outline"
          >
            {t("common.loadMore")}
          </Button>
        </div>
      )}

      {formState.type === "create" && (
        <SettlementAccountForm
          busy={busy}
          key="create"
          mode={{
            type: "create",
            defaultCurrency,
            onSubmit: (values) =>
              detached(
                runCommand({ type: "create", sellerProfileId, values }),
                "settlement-accounts.create",
              ),
          }}
          onCancel={() => {
            setFormState({ type: "closed" });
            setError(null);
          }}
          sellerCountry={sellerCountry}
        />
      )}

      {formState.type === "edit" && (
        <SettlementAccountForm
          busy={busy}
          key={formState.account.id}
          mode={{
            type: "edit",
            account: formState.account,
            onSubmit: (values) =>
              detached(
                runCommand({
                  type: "update",
                  sellerProfileId,
                  id: formState.account.id,
                  values,
                }),
                "settlement-accounts.update",
              ),
          }}
          onCancel={() => {
            setFormState({ type: "closed" });
            setError(null);
          }}
          sellerCountry={sellerCountry}
        />
      )}
    </div>
  );
};
