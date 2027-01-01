import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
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
import { formatUkSortCode } from "@stll/invoicing";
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
  settlementAccountsOptions,
} from "@/lib/organization/seller-profiles";
import type {
  SettlementAccount,
  SettlementAccountCommand,
  SettlementAccountCreateInput,
} from "@/lib/organization/seller-profiles";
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

const accountSummary = (account: SettlementAccount): string => {
  switch (account.scheme) {
    case "iban":
      return (account.iban ?? "").replace(/(.{4})(?=.)/gu, "$1 ");
    case "uk_domestic":
      return `${formatUkSortCode(account.sortCode ?? "")} / ${account.accountNumber ?? ""}`;
    case "us_domestic":
      return `${account.routingNumber ?? ""} / ${account.accountNumber ?? ""}`;
    default:
      account.scheme satisfies never;
      return panic("Unknown settlement account scheme");
  }
};

type AddSettlementAccountFormProps = {
  defaultCurrency: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (values: SettlementAccountCreateInput) => void;
};

const AddSettlementAccountForm = ({
  defaultCurrency,
  busy,
  onCancel,
  onSubmit,
}: AddSettlementAccountFormProps) => {
  const t = useTranslations();
  const [scheme, setScheme] = useState<SettlementAccountScheme>("iban");
  const [label, setLabel] = useState("");
  const [currency, setCurrency] = useState(defaultCurrency);
  const [bankName, setBankName] = useState("");
  const [iban, setIban] = useState("");
  const [bic, setBic] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [sortCode, setSortCode] = useState("");
  const [routingNumber, setRoutingNumber] = useState("");
  const [accountType, setAccountType] = useState<UsBankAccountType>("checking");

  const dirty =
    label.trim() !== "" ||
    bankName.trim() !== "" ||
    iban.trim() !== "" ||
    bic.trim() !== "" ||
    accountNumber.trim() !== "" ||
    sortCode.trim() !== "" ||
    routingNumber.trim() !== "";

  const handleCreate = () => {
    const trimmedLabel = label.trim();
    const normalizedCurrency = currency.trim().toUpperCase();
    const trimmedBankName = bankName.trim();
    const trimmedBic = bic.trim();
    let values: SettlementAccountCreateInput;
    switch (scheme) {
      case "iban":
        values = {
          scheme: "iban",
          label: trimmedLabel,
          currency: normalizedCurrency,
          iban: iban.trim(),
          ...(trimmedBic ? { bic: trimmedBic } : {}),
          ...(accountNumber.trim()
            ? { accountNumber: accountNumber.trim() }
            : {}),
          ...(trimmedBankName ? { bankName: trimmedBankName } : {}),
        };
        break;
      case "uk_domestic":
        values = {
          scheme: "uk_domestic",
          label: trimmedLabel,
          currency: normalizedCurrency,
          sortCode: sortCode.trim(),
          accountNumber: accountNumber.trim(),
          ...(trimmedBic ? { bic: trimmedBic } : {}),
          ...(trimmedBankName ? { bankName: trimmedBankName } : {}),
        };
        break;
      case "us_domestic":
        values = {
          scheme: "us_domestic",
          label: trimmedLabel,
          currency: normalizedCurrency,
          routingNumber: routingNumber.trim(),
          accountNumber: accountNumber.trim(),
          accountType,
          ...(trimmedBic ? { bic: trimmedBic } : {}),
          ...(trimmedBankName ? { bankName: trimmedBankName } : {}),
        };
        break;
    }
    onSubmit(values);
  };

  return (
    <div className="border-border flex flex-col gap-3 rounded-lg border p-3">
      <DialogFormState dirty={dirty} />
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("billing.settlementAccounts.label")}</FieldLabel>
          <Input
            disabled={busy}
            onChange={(e) => setLabel(e.target.value)}
            value={label}
          />
        </Field>
        <Field>
          <FieldLabel>{t("common.currency")}</FieldLabel>
          <Input
            disabled={busy}
            onChange={(e) => setCurrency(e.target.value.toUpperCase())}
            value={currency}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field>
          <FieldLabel>{t("billing.settlementAccounts.scheme")}</FieldLabel>
          <Select
            disabled={busy}
            onValueChange={(value) => {
              if (value !== null) {
                setScheme(value);
              }
            }}
            value={scheme}
          >
            <SelectTrigger>
              <SelectValue>{t(SCHEME_LABELS[scheme])}</SelectValue>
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
            onChange={(e) => setBankName(e.target.value)}
            value={bankName}
          />
        </Field>
      </div>

      {scheme === "iban" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel>{t("common.anonymizationLabels.iban")}</FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setIban(e.target.value)}
              value={iban}
            />
          </Field>
          <Field>
            <FieldLabel>{t("billing.sellerProfiles.bic")}</FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setBic(e.target.value)}
              value={bic}
            />
          </Field>
          <Field className="sm:col-span-2">
            <FieldLabel>
              {t("common.anonymizationLabels.bankAccountNumber")}
            </FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setAccountNumber(e.target.value)}
              value={accountNumber}
            />
          </Field>
        </div>
      )}

      {scheme === "uk_domestic" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel>{t("billing.settlementAccounts.sortCode")}</FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setSortCode(e.target.value)}
              value={sortCode}
            />
          </Field>
          <Field>
            <FieldLabel>
              {t("common.anonymizationLabels.bankAccountNumber")}
            </FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setAccountNumber(e.target.value)}
              value={accountNumber}
            />
          </Field>
        </div>
      )}

      {scheme === "us_domestic" && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field>
            <FieldLabel>
              {t("billing.settlementAccounts.routingNumber")}
            </FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setRoutingNumber(e.target.value)}
              value={routingNumber}
            />
          </Field>
          <Field>
            <FieldLabel>
              {t("common.anonymizationLabels.bankAccountNumber")}
            </FieldLabel>
            <Input
              dir="ltr"
              disabled={busy}
              onChange={(e) => setAccountNumber(e.target.value)}
              value={accountNumber}
            />
          </Field>
          <Field>
            <FieldLabel>
              {t("billing.settlementAccounts.accountType")}
            </FieldLabel>
            <Select
              disabled={busy}
              onValueChange={(value) => {
                if (value !== null) {
                  setAccountType(value);
                }
              }}
              value={accountType}
            >
              <SelectTrigger>
                <SelectValue>
                  {t(US_ACCOUNT_TYPE_LABELS[accountType])}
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
      )}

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
          disabled={busy || label.trim() === ""}
          disabledReason={busy ? t("common.saving") : undefined}
          onClick={handleCreate}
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
};

export const SettlementAccountsSection = ({
  organizationId,
  sellerProfileId,
  defaultCurrency,
}: SettlementAccountsSectionProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const query = useQuery(
    settlementAccountsOptions({ organizationId, sellerProfileId }),
  );
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  const mutateAccount = resourceMutation({
    mutation: "changeSettlementAccount",
    queryClient,
    scope: { type: "organization" },
    mutationFn: sendSettlementAccountCommand,
  });

  const runCommand = async (command: SettlementAccountCommand) => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    const result = await Result.tryPromise(async () => mutateAccount(command));
    setBusy(false);
    if (result.isErr()) {
      setError(result.error);
      return;
    }
    if (command.type === "create") {
      setAdding(false);
    }
  };

  const accounts = query.data?.items ?? [];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <Heading level={4} variant="label">
          {t("contacts.fields.bankAccounts")}
        </Heading>
        {!adding && (
          <Button
            disabled={busy}
            disabledReason={t("common.saving")}
            onClick={() => {
              setError(null);
              setAdding(true);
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

      {accounts.length === 0 && !adding ? (
        <ListEmpty>{t("billing.settlementAccounts.empty")}</ListEmpty>
      ) : (
        accounts.length > 0 && (
          <List>
            {accounts.map((account) => {
              const actions: readonly EntityAction[] = [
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
                      <BidiText>{accountSummary(account)}</BidiText>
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

      {adding && (
        <AddSettlementAccountForm
          busy={busy}
          defaultCurrency={defaultCurrency}
          onCancel={() => {
            setAdding(false);
            setError(null);
          }}
          onSubmit={(values) =>
            detached(
              runCommand({ type: "create", sellerProfileId, values }),
              "settlement-accounts.create",
            )
          }
        />
      )}
    </div>
  );
};
