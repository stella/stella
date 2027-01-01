import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { formatUkSortCode } from "@stll/invoicing";
import { Field, FieldLabel } from "@stll/ui/field";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { settlementAccountsOptions } from "@/lib/organization/seller-profiles";
import type { SettlementAccount } from "@/lib/organization/seller-profiles";
import { toSafeId } from "@/lib/safe-id";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";

const DEFAULT_VALUE = "__default__";

const formatAccountOption = (account: SettlementAccount): string => {
  let detail: string;
  switch (account.scheme) {
    case "iban":
      detail = (account.iban ?? "").replace(/(.{4})(?=.)/gu, "$1 ");
      break;
    case "uk_domestic":
      detail = `${formatUkSortCode(account.sortCode ?? "")} / ${account.accountNumber ?? ""}`;
      break;
    case "us_domestic":
      detail = `${account.routingNumber ?? ""} / ${account.accountNumber ?? ""}`;
      break;
  }
  return `${account.label} (${account.currency} · ${detail})`;
};

type InvoiceSettlementAccountPickerProps = {
  workspaceId: string;
  invoiceId: string;
  sellerProfileId: string;
  currency: string;
  settlementAccountId: string | null;
};

export const InvoiceSettlementAccountPicker = ({
  workspaceId,
  invoiceId,
  sellerProfileId,
  currency,
  settlementAccountId,
}: InvoiceSettlementAccountPickerProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const canReadAccounts = usePermissions({
    organizationSettings: ["update"],
  });
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);

  const query = useQuery({
    ...settlementAccountsOptions({
      organizationId: user.activeOrganizationId,
      sellerProfileId,
    }),
    enabled: canReadAccounts && canUpdateInvoice,
  });

  if (!canReadAccounts || !canUpdateInvoice || query.isError) {
    return null;
  }
  const accounts = query.data?.items ?? [];
  if (accounts.length === 0) {
    return null;
  }

  const defaultForCurrency = accounts.find(
    (account) => account.currency === currency && account.isDefault,
  );
  const selectedValue = settlementAccountId ?? DEFAULT_VALUE;
  const selectedAccount = accounts.find(
    (account) => account.id === settlementAccountId,
  );

  const handleChange = async (nextValue: string | null) => {
    if (nextValue === null || saving) {
      return;
    }
    const nextAccountId =
      nextValue === DEFAULT_VALUE
        ? null
        : toSafeId<"settlementAccount">(nextValue);
    setSaving(true);
    const result = await Result.tryPromise(async () =>
      invokeCapability("invoices.update", async (request) =>
        unwrapApiResponse(
          await api
            .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .patch({ settlementAccountId: nextAccountId }, request),
        ),
      ),
    );
    setSaving(false);
    if (result.isErr()) {
      notifyUserError(result.error, t("common.somethingWentWrong"));
      return;
    }
    await queryClient.invalidateQueries({
      queryKey: invoicesKeys.all(workspaceId),
    });
  };

  const defaultOptionLabel = defaultForCurrency
    ? t("billing.settlementAccounts.defaultOptionWithAccount", {
        label: defaultForCurrency.label,
      })
    : t("billing.settlementAccounts.defaultOption");

  return (
    <Field className="max-w-sm">
      <FieldLabel>{t("billing.settlementAccounts.invoicePicker")}</FieldLabel>
      <Select
        disabled={saving}
        onValueChange={(value) =>
          detached(handleChange(value), "invoice-settlement.update")
        }
        value={selectedValue}
      >
        <SelectTrigger>
          <SelectValue>
            {selectedAccount
              ? formatAccountOption(selectedAccount)
              : defaultOptionLabel}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          <SelectItem value={DEFAULT_VALUE}>{defaultOptionLabel}</SelectItem>
          {accounts.map((account) => (
            <SelectItem key={account.id} value={account.id}>
              {formatAccountOption(account)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </Field>
  );
};
