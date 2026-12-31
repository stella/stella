import { useRef, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useMountEffect } from "@stll/ui/effects";
import { Label } from "@stll/ui/label";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  Sheet,
  SheetClose,
  SheetDescription,
  SheetHeader,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { Skeleton } from "@stll/ui/skeleton";

import {
  InvoiceComposer,
  IssuedState,
  PrefillReadProblem,
  useWorkBeingSaved,
} from "@/components/billing/invoice-composer";
import type { SavedInvoice } from "@/components/billing/invoice-composer";
import {
  billableCurrencies,
  heldCurrency,
} from "@/components/billing/invoice-composer.logic";
import { DatePickerPopover } from "@/components/date-picker-popover";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { InvoicePrefillGrant } from "@/lib/organization/permissions/permission-grant";
import { clientInvoicePrefillOptions } from "@/lib/workspaces/queries/invoices";

type ClientInvoiceComposerProps = {
  grant: InvoicePrefillGrant;
  clientId: string;
  clientName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

export const ClientInvoiceComposer = ({
  grant,
  clientId,
  clientName,
  open,
  onOpenChange,
}: ClientInvoiceComposerProps) => {
  const t = useTranslations();
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="block-end" closeLabel={t("common.close")}>
        <SheetHeader>
          <SheetTitle>{t("billing.clientComposer.title")}</SheetTitle>
          <SheetDescription>
            <bdi>{clientName}</bdi>
          </SheetDescription>
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          {open && (
            <ClientInvoiceSelection
              key={clientId}
              clientId={clientId}
              grant={grant}
            />
          )}
        </ScrollArea>
      </SheetPopup>
    </Sheet>
  );
};

/**
 * The currency being invoiced. One the person chose holds for every period; a
 * default holds for the period it was offered in.
 */
type InvoicedCurrency =
  | { type: "chosen"; currency: string }
  | { type: "default"; currency: string; period: string };

/**
 * The currency to invoice. The one a composer opened in, by choice or by
 * default, holds for as long as the client's work offers it.
 */
const useInvoicedCurrency = (
  offered: readonly string[],
  period: string,
  recovering: boolean,
) => {
  const [invoiced, setInvoiced] = useState<InvoicedCurrency | null>(null);
  const held =
    invoiced === null ||
    (invoiced.type === "default" && invoiced.period !== period)
      ? null
      : invoiced.currency;
  // After a refusal, opening another currency would select all its work.
  const currencies =
    recovering && held !== null && !offered.includes(held)
      ? [held, ...offered]
      : offered;
  return {
    currencies,
    currency: heldCurrency({
      held,
      offered: currencies,
      preferred: offered.at(0),
    }),
    choose: (currency: string) => setInvoiced({ type: "chosen", currency }),
    open: (currency: string) => {
      if (currency !== held) {
        setInvoiced({ type: "default", currency, period });
      }
    },
  };
};

const OpenedInvoiceComposer = ({
  onOpen,
  ...props
}: ComponentProps<typeof InvoiceComposer> & { onOpen: () => void }) => {
  useMountEffect(onOpen);
  return <InvoiceComposer {...props} />;
};

const ClientInvoiceSelection = ({
  clientId,
  grant,
}: {
  clientId: string;
  grant: InvoicePrefillGrant;
}) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const periodFields = useRef<HTMLDivElement>(null);
  const [periodStart, setPeriodStart] = useState<string | null>(null);
  const [periodEnd, setPeriodEnd] = useState<string | null>(null);
  // Saving refreshes the prefill below, which may then offer other work or
  // none, so the confirmation lives above everything the prefill decides.
  const [saved, setSaved] = useState<SavedInvoice | null>(null);
  const options = clientInvoicePrefillOptions(grant, {
    organizationId: activeOrganizationId,
    userId,
    clientId,
    period: { periodStart, periodEnd },
  });
  const query = useQuery(options);
  const period = `${periodStart ?? ""}:${periodEnd ?? ""}`;
  const {
    work,
    submitted,
    scopeLocked,
    release,
    onSaveProgress,
    refusal,
    readFailed,
  } = useWorkBeingSaved({
    query,
    queryKey: options.queryKey,
  });
  const matters = work?.matters.filter(
    (matter) => matter.prefill.billingMode !== "flat_fee",
  );
  const hasFlatFeeMatters =
    work?.matters.some((matter) => matter.prefill.billingMode === "flat_fee") ??
    false;
  const offered =
    matters === undefined
      ? []
      : billableCurrencies(matters.map((matter) => matter.prefill));
  const { currencies, currency, choose, open } = useInvoicedCurrency(
    offered,
    period,
    submitted !== undefined,
  );
  // An invoice has one currency: only the matters with work in it take part.
  const inCurrency = (matter: NonNullable<typeof matters>[number]) =>
    matter.prefill.timeEntries.some((entry) => entry.currency === currency) ||
    matter.prefill.expenses.some((expense) => expense.currency === currency);
  const currencyMatters = matters?.filter(inCurrency);
  // Keep the editor mounted through an empty result. Only the current read supplies lines.
  const first =
    currencyMatters?.at(0) ??
    submitted?.matters.find(
      (matter) =>
        matter.prefill.billingMode !== "flat_fee" && inCurrency(matter),
    );
  const validPeriod =
    periodStart === null || periodEnd === null || periodStart <= periodEnd;
  const readProblem =
    readFailed || (query.isPending && query.fetchStatus !== "fetching") ? (
      <PrefillReadProblem query={query} />
    ) : null;
  let content: ReactNode;
  if (!validPeriod) {
    content = (
      <p role="alert" className="text-destructive px-4 text-sm sm:px-6">
        {t("billing.clientComposer.invalidPeriod")}
      </p>
    );
  } else if (query.isPending && readProblem === null) {
    content = (
      <div className="flex flex-col gap-4 p-6">
        <Skeleton className="h-10 w-64" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  } else if (work === undefined) {
    content = readProblem;
  } else if (
    first === undefined ||
    currency === undefined ||
    currencyMatters === undefined
  ) {
    content = (
      <p className="text-muted-foreground p-6 text-sm">
        {t("billing.invoiceComposer.nothingToBill")}
      </p>
    );
  } else {
    content = (
      <OpenedInvoiceComposer
        grant={grant}
        onOpen={() => open(currency)}
        key={`${clientId}:${period}:${currency}`}
        onSaved={setSaved}
        onSaveProgress={onSaveProgress}
        refusal={refusal}
        // Approvals are per matter; the client view has no single matter to
        // send an approver to, so it shows no pending-approval hint.
        pendingApprovalCount={0}
        workspaceId={first.workspaceId}
        client={{
          clientId,
          matters: currencyMatters,
          periodFields,
          emptyAction: (
            <SheetClose render={<Button />}>{t("common.done")}</SheetClose>
          ),
        }}
        prefill={{
          ...first.prefill,
          currency,
          billingMode: "hourly",
          flatFeeAmount: null,
          timeEntries: currencyMatters.flatMap(
            (matter) => matter.prefill.timeEntries,
          ),
          expenses: currencyMatters.flatMap(
            (matter) => matter.prefill.expenses,
          ),
        }}
      />
    );
  }
  if (saved !== null) {
    return (
      <IssuedState
        grant={grant}
        actions={
          <Button onClick={() => setSaved(null)} variant="outline">
            {t("billing.invoices.createInvoice")}
          </Button>
        }
        buyerName={saved.buyerName}
        invoice={saved.invoice}
        workspaceId={saved.invoice.workspaceId}
      />
    );
  }
  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4">
      <div ref={periodFields} className="flex flex-wrap gap-4 px-4 sm:px-6">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="client-invoice-period-start">
            {t("billing.clientComposer.periodStart")}
          </Label>
          <DatePickerPopover
            day="organization"
            disabled={scopeLocked}
            id="client-invoice-period-start"
            dateInputLabel={t("billing.clientComposer.periodStart")}
            value={periodStart}
            onChange={(day) => {
              if (!scopeLocked && day !== periodStart) {
                release();
                setPeriodStart(day);
              }
            }}
            yearlessDate="nearest"
            variant="field"
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="client-invoice-period-end">
            {t("billing.clientComposer.periodEnd")}
          </Label>
          <DatePickerPopover
            day="organization"
            disabled={scopeLocked}
            id="client-invoice-period-end"
            dateInputLabel={t("billing.clientComposer.periodEnd")}
            value={periodEnd}
            onChange={(day) => {
              if (!scopeLocked && day !== periodEnd) {
                release();
                setPeriodEnd(day);
              }
            }}
            yearlessDate={periodStart ? { onOrAfter: periodStart } : "nearest"}
            variant="field"
          />
        </div>
        {currency !== undefined && currencies.length > 1 && (
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="client-invoice-currency">
              {t("common.currency")}
            </Label>
            <Select
              disabled={scopeLocked}
              onValueChange={(value) => {
                const next = currencies.find((option) => option === value);
                if (next !== undefined && next !== currency && !scopeLocked) {
                  release();
                  choose(next);
                }
              }}
              value={currency}
            >
              <SelectTrigger className="w-28" id="client-invoice-currency">
                <SelectValue>{currency}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {currencies.map((option) => (
                  <SelectItem key={option} value={option}>
                    {option}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        )}
      </div>
      {hasFlatFeeMatters && (
        <p className="text-muted-foreground px-4 text-sm sm:px-6">
          {t("billing.clientComposer.flatFeeNote")}
        </p>
      )}
      {/* A refresh that failed leaves the invoice being prepared in place. */}
      {work !== undefined && readProblem}
      {content}
    </div>
  );
};
