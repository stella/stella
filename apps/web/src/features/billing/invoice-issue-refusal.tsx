import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { InvoiceIssueBlockerCode } from "@stll/api-contract/billing";

import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  INVOICE_ISSUE_ERROR_KEYS,
  INVOICE_ISSUE_FIXES,
} from "@/lib/errors/invoice-issue";
import { notifyUserError } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invoiceVatRecalculationKey } from "@/lib/workspaces/mutations/invoices";
import type { InvoiceTransition } from "@/lib/workspaces/mutations/invoices";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";

type InvoiceIssueRefusalProps = {
  invoiceId: string;
  refusal: NonNullable<InvoiceTransition["issueRefusal"]>;
  workspaceId: string;
};

/** Why a draft was not issued, with the step that resolves it. */
export const InvoiceIssueRefusal = ({
  invoiceId,
  refusal: { code, clear },
  workspaceId,
}: InvoiceIssueRefusalProps) => {
  const t = useTranslations();
  return (
    <div className="flex flex-wrap items-center gap-2" role="alert">
      <span className="text-destructive text-sm">
        {t(INVOICE_ISSUE_ERROR_KEYS[code])}
      </span>
      <IssueRefusalFix
        code={code}
        invoiceId={invoiceId}
        onRecalculated={clear}
        workspaceId={workspaceId}
      />
    </div>
  );
};

type RecalculateVatButtonProps = {
  invoiceId: string;
  onRecalculated: () => void;
  workspaceId: string;
};

const IssueRefusalFix = ({
  code,
  ...props
}: RecalculateVatButtonProps & { code: InvoiceIssueBlockerCode }) => {
  const t = useTranslations();
  const fix = INVOICE_ISSUE_FIXES[code];
  switch (fix.type) {
    case "settings":
      return (
        <Link className="text-sm underline underline-offset-4" to={fix.to}>
          {t(fix.labelKey)}
        </Link>
      );
    case "recalculate_vat":
      return <RecalculateVatButton {...props} />;
    // A stored draft keeps its own copy of the client's details, so the
    // contact does not change it; the message says what is missing.
    case "client_contact":
    case "client_address":
    case "invoice_field":
      return null;
    default:
      fix satisfies never;
      return panic("Unknown invoice issue fix");
  }
};

/** Shows the new total and leaves issuing to the person. */
const RecalculateVatButton = ({
  invoiceId,
  onRecalculated,
  workspaceId,
}: RecalculateVatButtonProps) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const recalculate = useMutation({
    mutationKey: invoiceVatRecalculationKey(workspaceId, invoiceId),
    mutationFn: resourceMutation({
      mutation: "recalculateInvoiceVat",
      queryClient,
      mutationFn: async (target: { workspaceId: string; invoiceId: string }) =>
        await invokeCapability("invoices.update", async (request) =>
          unwrapApiResponse(
            await api
              .invoices({
                workspaceId: toSafeId<"workspace">(target.workspaceId),
              })({ invoiceId: toSafeId<"invoice">(target.invoiceId) })
              .patch({ recalculateVat: true }, request),
          ),
        ),
    }),
    onSuccess: async () => {
      // The invoice stays blocked until the new total is on the page.
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      onRecalculated();
    },
    onError: (error) => notifyUserError(error, t("common.somethingWentWrong")),
  });
  return (
    <InvoiceActionButton
      loading={recalculate.isPending}
      onClick={() => recalculate.mutate({ workspaceId, invoiceId })}
      size="sm"
      variant="outline"
    >
      {t("billing.invoices.recalculateVat")}
    </InvoiceActionButton>
  );
};
