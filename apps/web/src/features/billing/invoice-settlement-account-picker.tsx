import { useState } from "react";

import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { formatSettlementAccountSummary } from "@stll/invoicing";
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
import {
  settlementAccountCoordinatesOf,
  settlementAccountsOptions,
} from "@/lib/organization/seller-profiles";
import type { SettlementAccount } from "@/lib/organization/seller-profiles";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

const DEFAULT_VALUE = "__default__";

const formatAccountOption = (account: SettlementAccount): string =>
  `${account.label} (${account.currency} · ${formatSettlementAccountSummary(settlementAccountCoordinatesOf(account))})`;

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
  const canUpdateInvoice = usePermissions({ invoice: ["update"] });
  const queryClient = useQueryClient();
  const [saving, setSaving] = useState(false);

  const query = useInfiniteQuery({
    ...settlementAccountsOptions({
      organizationId: user.activeOrganizationId,
      sellerProfileId,
    }),
    enabled: canUpdateInvoice,
  });

  if (!canUpdateInvoice || query.isError) {
    return null;
  }
  const allAccounts =
    query.data === undefined
      ? []
      : query.data.pages.flatMap((page) => page.items);
  const accounts = allAccounts.filter(
    (account) => account.currency === currency,
  );
  if (accounts.length === 0 && settlementAccountId === null) {
    if (query.isSuccess && allAccounts.length > 0) {
      return (
        <p className="text-muted-foreground max-w-prose text-xs" role="status">
          {t("billing.settlementAccounts.missingForCurrency", { currency })}
        </p>
      );
    }
    return null;
  }

  const defaultForCurrency = accounts.find((account) => account.isDefault);
  const selectedValue = settlementAccountId ?? DEFAULT_VALUE;
  const selectedAccount = accounts.find(
    (account) => account.id === settlementAccountId,
  );
  const isSelectedUnavailable =
    settlementAccountId !== null &&
    !query.isPending &&
    selectedAccount === undefined;

  const mutateSettlementAccount = resourceMutation({
    mutation: "updateInvoiceSettlementAccount",
    queryClient,
    mutationFn: async (variables: {
      workspaceId: string;
      settlementAccountId: ReturnType<
        typeof toSafeId<"settlementAccount">
      > | null;
    }) =>
      invokeCapability("invoices.update", async (request) =>
        unwrapApiResponse(
          await api
            .invoices({
              workspaceId: toSafeId<"workspace">(variables.workspaceId),
            })({
              invoiceId: toSafeId<"invoice">(invoiceId),
            })
            .patch(
              { settlementAccountId: variables.settlementAccountId },
              request,
            ),
        ),
      ),
  });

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
      mutateSettlementAccount({
        workspaceId,
        settlementAccountId: nextAccountId,
      }),
    );
    setSaving(false);
    if (result.isErr()) {
      notifyUserError(
        result.error,
        t("billing.settlementAccounts.invoicePicker"),
      );
    }
  };

  const defaultOptionLabel = defaultForCurrency
    ? t("billing.settlementAccounts.defaultOptionWithAccount", {
        label: defaultForCurrency.label,
      })
    : t("billing.settlementAccounts.defaultOption");

  let selectedOptionLabel = defaultOptionLabel;
  if (selectedAccount) {
    selectedOptionLabel = formatAccountOption(selectedAccount);
  } else if (isSelectedUnavailable) {
    selectedOptionLabel = t("billing.settlementAccounts.unavailableOption");
  }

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
          <SelectValue>{selectedOptionLabel}</SelectValue>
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
      {isSelectedUnavailable && (
        <p className="text-destructive text-xs" role="alert">
          {t("billing.settlementAccounts.unavailableWarning")}
        </p>
      )}
    </Field>
  );
};
