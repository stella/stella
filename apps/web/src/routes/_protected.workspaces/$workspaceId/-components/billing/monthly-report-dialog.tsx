import { useState } from "react";

import { queryOptions, useMutation, useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import {
  INVOICE_REPORT_FORMATS,
  type InvoiceReport,
  type InvoiceReportFormat,
} from "@stll/api-contract/invoice-report";
import { invoicePaymentDays } from "@stll/invoicing/payment-amounts";
import { parsePlainDate } from "@stll/time";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { Button } from "@stll/ui/button";
import { DetailsGrid, DetailsItem } from "@stll/ui/details-grid";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { Heading } from "@stll/ui/heading";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  DownloadIcon,
} from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableFooter,
  TableHead,
  TableHeader,
  TableRow,
} from "@stll/ui/table";

import { formatCurrencyAmount } from "@/components/billing/format-currency";
import {
  MEDIUM_DATE,
  plainDateEpoch,
} from "@/components/billing/format-plain-date";
import { INVOICE_DOCUMENT_TYPE_LABELS } from "@/components/billing/invoice-document-type";
import {
  invoiceExportAccept,
  PRODUCT_NAMES,
} from "@/features/billing/invoice-export-formats";
import { useInvoiceXmlRefusal } from "@/features/billing/invoice-xml-refusal";
import { useFormatter } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { appToday } from "@/lib/local-iso-date";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import { downloadInvoiceFile } from "./invoice-download";

export const MonthlyReportDialog = ({
  grant,
  onClose,
}: {
  grant: BillingReadGrant;
  onClose: () => void;
}) => {
  const { id: userId, activeOrganizationId: organizationId } =
    useAuthenticatedUser();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogPopup className="max-w-3xl">
        <MonthlyReport
          grant={grant}
          key={JSON.stringify([organizationId, userId])}
          organizationId={organizationId}
          userId={userId}
        />
      </DialogPopup>
    </Dialog>
  );
};

const ARCHIVE_TIMEOUT_MS = 120_000;

type MonthlyReportOptions = {
  organizationId: string;
  userId: string;
  month: string;
  basis: InvoiceReport["basis"];
};

const reconcileReport = (report: InvoiceReport) => {
  const groups = [];
  const documents = new Set<string>();
  for (const group of report.groups) {
    let excess = 0;
    for (const doc of group.documents) {
      if (
        !doc.id ||
        documents.has(doc.id) ||
        !Number.isSafeInteger(doc.currentExcess) ||
        doc.currentExcess < 0 ||
        (doc.currentExcess > 0 &&
          (doc.outstanding !== 0 || doc.documentType === "credit_note"))
      ) {
        return null;
      }
      documents.add(doc.id);
      excess += doc.currentExcess;
    }
    const payments = invoicePaymentDays(group.payments);
    if (
      !Number.isSafeInteger(excess) ||
      excess !== group.currentExcess ||
      !payments ||
      !Array.isArray(group.legacySettlements) ||
      payments.days.some(({ paidOn }) => paidOn.slice(0, 7) !== report.month) ||
      payments.received !== group.received ||
      payments.refunded !== group.refunded
    ) {
      return null;
    }
    const ids = new Set(group.payments.map(({ id }) => id));
    for (const { id, recordDate, amount } of group.legacySettlements) {
      if (
        !id ||
        ids.has(id) ||
        !Number.isSafeInteger(amount) ||
        amount === 0 ||
        !parsePlainDate(recordDate) ||
        recordDate.slice(0, 7) !== report.month
      ) {
        return null;
      }
      ids.add(id);
    }
    groups.push({ ...group, paymentSummary: payments });
  }
  return { ...report, groups };
};

const monthlyReportOptions = (
  grant: BillingReadGrant,
  { organizationId, userId, month, basis }: MonthlyReportOptions,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: [
        ...invoicesKeys.root(),
        "monthly",
        organizationId,
        userId,
        month,
        basis,
      ],
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api["invoice-reports"].monthly.get({
            grant,
            query: { month, basis },
            fetch: { signal },
          }),
        ),
      select: reconcileReport,
      gcTime: 0,
    }),
    {
      resources: [RESOURCE_TYPE.INVOICE, RESOURCE_TYPE.WORKSPACE],
      scope: { type: "organization", organizationId, userId },
    },
  );

const MonthlyReport = ({
  grant,
  organizationId,
  userId,
}: {
  grant: BillingReadGrant;
  organizationId: string;
  userId: string;
}) => {
  const t = useTranslations();
  const formatter = useFormatter();
  const locale = useMessageLocale();
  const [period, setPeriod] = useState(() =>
    appToday().with({ day: 1 }).subtract({ months: 1 }),
  );
  const [basis, setBasis] = useState<InvoiceReport["basis"]>("issue");
  const [format, setFormat] = useState<InvoiceReportFormat>("none");
  const month = period.toString().slice(0, 7);
  const report = useQuery(
    monthlyReportOptions(grant, { organizationId, userId, month, basis }),
  );
  const refresh = () => detached(report.refetch(), "invoice-reports.refresh");
  const refusal = useInvoiceXmlRefusal({
    selection: JSON.stringify([month, basis, report.data?.revision]),
    description: t("billing.accountant.xmlRefusal", {
      option: t("billing.accountant.noImport"),
    }),
  });
  const download = useMutation({
    mutationFn: async (
      request: Pick<InvoiceReport, "month" | "basis" | "revision"> & {
        format: InvoiceReportFormat;
      },
    ) =>
      await invokeCapability(
        "invoice-reports.monthly.export",
        async (options) => {
          const response = await api["invoice-reports"].monthly.export.post(
            request,
            {
              ...options,
              headers: {
                "Accept-Language": locale,
                Accept: invoiceExportAccept(request.format),
                ...options.headers,
              },
              fetch: { timeoutMs: ARCHIVE_TIMEOUT_MS },
            },
          );
          if (refusal.review(response.error)) {
            return null;
          }
          return unwrapApiResponse(response).downloadUrl;
        },
      ),
    onError: (error) => {
      if (APIError.is(error) && error.code === "invoice_total_changed") {
        notifyUserError(error, t("billing.accountant.changed"));
        refresh();
        return;
      }
      notifyUserError(error, failureMessage(error));
    },
  });
  const failureMessage = (error: unknown) => {
    if (APIError.is(error) && error.code !== undefined) {
      switch (error.code) {
        case "invoice_export_empty":
          return t("common.noResults");
        case "invoice_export_missing_seller":
          return t("billing.invoiceComposer.addSellerProfile");
        case "invoice_export_too_many":
        case "invoice_report_archive_too_large":
          return t("billing.accountant.large");
        case "invoice_export_home_currency_vat":
        case "invoice_report_import_unsupported":
        case "invoice_export_advance_deduction_unsupported":
          return t("billing.accountant.unsupported");
        default:
          break;
      }
    }
    return t("workspaces.views.exportFailed");
  };
  const preview =
    report.isSuccess &&
    report.data?.month === month &&
    report.data.basis === basis
      ? report.data
      : null;
  const busy = download.isPending;
  return (
    <>
      {refusal.dialog}
      <DialogHeader>
        <DialogTitle>{t("billing.accountant.title")}</DialogTitle>
        <DialogDescription>{t("billing.accountant.scope")}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              aria-label={t("common.datePicker.previousMonth")}
              variant="ghost"
              size="icon"
              disabled={busy}
              disabledReason={t("common.preparing")}
              onClick={() => setPeriod(period.subtract({ months: 1 }))}
            >
              <DirectionalIcon icon={ChevronLeftIcon} />
            </Button>
            <span className="min-w-32 text-center text-sm font-medium">
              {formatter.dateTime(plainDateEpoch(period.toString()), {
                month: "long",
                year: "numeric",
                timeZone: "UTC",
              })}
            </span>
            <Button
              aria-label={t("common.datePicker.nextMonth")}
              variant="ghost"
              size="icon"
              disabled={busy}
              disabledReason={t("common.preparing")}
              onClick={() => setPeriod(period.add({ months: 1 }))}
            >
              <DirectionalIcon icon={ChevronRightIcon} />
            </Button>
          </div>
          <Select
            disabled={busy}
            value={basis}
            onValueChange={(value) => {
              if (value) {
                setBasis(value);
              }
            }}
          >
            <SelectTrigger aria-label={t("common.date")}>
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="issue">
                {t("billing.invoices.invoiceDate")}
              </SelectItem>
              <SelectItem value="supply">
                {t("billing.invoiceComposer.taxableSupplyDate")}
              </SelectItem>
            </SelectPopup>
          </Select>
        </div>
        {basis === "supply" && (
          <p className="text-muted-foreground text-xs">
            {t("billing.accountant.fallback")}
          </p>
        )}
        {(report.isError || (report.isSuccess && !preview)) && (
          <div role="alert">
            {failureMessage(report.error)}{" "}
            <Button variant="outline" size="sm" onClick={refresh}>
              {t("common.retry")}
            </Button>
          </div>
        )}
        {report.isPending && <Loader label={t("common.loading")} size="sm" />}
        {preview && preview.groups.length === 0 && (
          <p className="text-muted-foreground py-6 text-center text-sm">
            {t("common.noResults")}
          </p>
        )}
        {preview?.groups.map((group) => (
          <ReportGroup
            key={JSON.stringify([group.sellerId, group.currency])}
            group={group}
          />
        ))}
      </DialogPanel>
      <DialogFooter>
        <Select
          disabled={busy}
          value={format}
          onValueChange={(value) => {
            if (value) {
              setFormat(value);
            }
          }}
        >
          <SelectTrigger aria-label={t("billing.invoices.export.accounting")}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup>
            {INVOICE_REPORT_FORMATS.map((option) => (
              <SelectItem key={option} value={option}>
                {option === "none"
                  ? t("billing.accountant.noImport")
                  : PRODUCT_NAMES[option]}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {preview && preview.groups.length > 0 && (
          <Button
            disabled={busy || report.isFetching}
            disabledReason={t("common.preparing")}
            onClick={() =>
              download.mutate(
                {
                  month: preview.month,
                  basis: preview.basis,
                  revision: preview.revision,
                  format,
                },
                {
                  onSuccess: (url) => {
                    if (url !== null) {
                      downloadInvoiceFile(url);
                    }
                  },
                },
              )
            }
          >
            {busy ? (
              <Loader
                label={t("billing.invoices.export.exporting")}
                size="sm"
              />
            ) : (
              <DownloadIcon />
            )}
            {t("billing.accountant.download")}
          </Button>
        )}
      </DialogFooter>
    </>
  );
};

const ReportGroup = ({
  group,
}: {
  group: NonNullable<ReturnType<typeof reconcileReport>>["groups"][number];
}) => {
  const t = useTranslations();
  const formatter = useFormatter();
  const money = (value: number) => formatCurrencyAmount(value, group.currency);
  const date = (value: string) =>
    formatter.dateTime(plainDateEpoch(value), MEDIUM_DATE);
  const byMethod = (
    label: string,
    methods: typeof group.paymentSummary.methods,
  ) =>
    methods.map(({ method, received, refunded }) => (
      <TableRow key={method}>
        <TableCell>{label}</TableCell>
        <TableCell>
          {t(`billing.invoices.payments.methods.${method}`)}
        </TableCell>
        <TableCell numeric align="end">
          {money(received)}
        </TableCell>
        <TableCell numeric align="end">
          {money(refunded)}
        </TableCell>
      </TableRow>
    ));
  const totals = [
    [t("common.invoices"), group.issued],
    [t("billing.accountant.advances"), group.advances],
    [t("billing.invoices.creditNotes"), group.credits],
    [t("eInvoice.vat"), group.vat],
    [t("billing.accountant.received"), group.received],
    [t("billing.accountant.refunded"), group.refunded],
    [t("billing.accountant.outstanding"), group.outstanding],
    [t("billing.accountant.currentExcess"), group.currentExcess],
  ] as const;
  return (
    <section className="flex flex-col gap-3 border-t pt-3 text-sm">
      <Heading level={3} variant="label">
        <bdi>{group.sellerName}</bdi> · {group.currency}
      </Heading>
      <DetailsGrid orientation="vertical">
        {totals.map(([label, amount]) => (
          <DetailsItem key={label} label={label}>
            <span className="tabular-nums">{money(amount)}</span>
          </DetailsItem>
        ))}
      </DetailsGrid>
      {group.documents.length > 0 && (
        <Accordion>
          <AccordionItem value="rows">
            <AccordionTrigger size="compact">
              {t("common.documents")} (
              {formatter.number(group.documents.length)})
            </AccordionTrigger>
            <AccordionPanel size="compact">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("common.reference")}</TableHead>
                    <TableHead>{t("billing.invoices.invoiceDate")}</TableHead>
                    <TableHead>
                      {t("billing.invoiceComposer.taxableSupplyDate")}
                    </TableHead>
                    <TableHead align="end">{t("eInvoice.vat")}</TableHead>
                    <TableHead align="end">{t("billing.total")}</TableHead>
                    <TableHead align="end">
                      {t("billing.accountant.outstanding")}
                    </TableHead>
                    <TableHead align="end">
                      {t("billing.accountant.currentExcess")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {group.documents.map((doc) => (
                    <TableRow key={doc.id}>
                      <TableCell>
                        {t(INVOICE_DOCUMENT_TYPE_LABELS[doc.documentType])}{" "}
                        <bdi>{doc.number}</bdi>
                      </TableCell>
                      <TableCell>{date(doc.issueDate)}</TableCell>
                      <TableCell>
                        {doc.taxableSupplyDate && date(doc.taxableSupplyDate)}
                      </TableCell>
                      <TableCell numeric align="end">
                        {money(doc.vat)}
                      </TableCell>
                      <TableCell numeric align="end">
                        {money(doc.gross)}
                      </TableCell>
                      <TableCell numeric align="end">
                        {money(doc.outstanding)}
                      </TableCell>
                      <TableCell numeric align="end">
                        {money(doc.currentExcess)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
      {group.payments.length > 0 && (
        <Accordion>
          <AccordionItem value="rows">
            <AccordionTrigger size="compact">
              {t("billing.invoices.payments.title")} (
              {formatter.number(group.payments.length)})
            </AccordionTrigger>
            <AccordionPanel size="compact">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>
                      {t("billing.invoices.payments.paidOn")}
                    </TableHead>
                    <TableHead>
                      {t("billing.invoices.payments.method")}
                    </TableHead>
                    <TableHead align="end">
                      {t("billing.accountant.received")}
                    </TableHead>
                    <TableHead align="end">
                      {t("billing.accountant.refunded")}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                {group.paymentSummary.days.map(({ paidOn, methods }) => (
                  <TableBody key={paidOn}>
                    {byMethod(date(paidOn), methods)}
                  </TableBody>
                ))}
                {group.paymentSummary.days.length > 1 && (
                  <TableFooter>
                    {byMethod(t("billing.total"), group.paymentSummary.methods)}
                  </TableFooter>
                )}
              </Table>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("billing.numberSeries.invoice")}</TableHead>
                    <TableHead>
                      {t("billing.invoices.payments.paidOn")}
                    </TableHead>
                    <TableHead>
                      {t("billing.invoices.payments.method")}
                    </TableHead>
                    <TableHead>{t("common.reference")}</TableHead>
                    <TableHead align="end">{t("billing.amount")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {group.payments.map((payment) => (
                    <TableRow key={payment.id}>
                      <TableCell dir="auto">{payment.number}</TableCell>
                      <TableCell>{date(payment.paidOn)}</TableCell>
                      <TableCell>
                        {t(
                          `billing.invoices.payments.methods.${payment.method}`,
                        )}
                      </TableCell>
                      <TableCell dir="auto">{payment.reference}</TableCell>
                      <TableCell numeric align="end">
                        {money(payment.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
      {group.legacySettlements.length > 0 && (
        <Accordion>
          <AccordionItem value="legacy">
            <AccordionTrigger size="compact">
              {t("billing.accountant.legacySettlements")} (
              {formatter.number(group.legacySettlements.length)})
            </AccordionTrigger>
            <AccordionPanel size="compact">
              <p>{t("billing.accountant.legacyHint")}</p>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t("billing.numberSeries.invoice")}</TableHead>
                    <TableHead>{t("billing.accountant.recordDate")}</TableHead>
                    <TableHead align="end">{t("billing.amount")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {group.legacySettlements.map((entry) => (
                    <TableRow key={entry.id}>
                      <TableCell dir="auto">{entry.number}</TableCell>
                      <TableCell>{date(entry.recordDate)}</TableCell>
                      <TableCell numeric align="end">
                        {money(entry.amount)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </AccordionPanel>
          </AccordionItem>
        </Accordion>
      )}
    </section>
  );
};
