import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DownloadIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "@stll/ui/menu";

import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { useMessageLocale } from "@/i18n/message-locale";
import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { toSafeId } from "@/lib/safe-id";

import { downloadInvoiceFile, PRODUCT_NAMES } from "./invoice-download";
import { useInvoiceXmlRefusal } from "./invoice-xml-refusal";
import { MonthlyReportDialog } from "./monthly-report-dialog";

/** The formats the export endpoint accepts. */
type InvoiceExportFormat = Parameters<
  ReturnType<typeof api.invoices>["export"]["post"]
>[0]["format"];

type FormatLabel = TranslationKey | { name: string };

const FORMAT_GROUPS = [
  {
    labelKey: "billing.invoices.export.spreadsheets",
    formats: [
      ["xlsx", "billing.invoices.export.xlsx"],
      ["xlsx_lines", "billing.invoices.export.xlsxLines"],
      ["xlsx_payments", "billing.invoices.export.xlsxPayments"],
      ["eso9", "billing.invoices.export.eso9"],
    ],
  },
  {
    labelKey: "billing.invoices.export.accounting",
    formats: [
      ["pohoda", { name: PRODUCT_NAMES.pohoda }],
      ["money_s3", { name: PRODUCT_NAMES.money_s3 }],
      ["flexibee", { name: PRODUCT_NAMES.flexibee }],
      ["isdoc", "billing.invoices.export.isdoc"],
    ],
  },
  {
    labelKey: "billing.invoices.export.eBilling",
    formats: [
      ["ubl", { name: PRODUCT_NAMES.ubl }],
      ["peppol_sk", "billing.invoices.export.peppolSk"],
      ["ksef_fa3", "billing.invoices.export.ksefFa3"],
      ["ledes_1998b", { name: PRODUCT_NAMES.ledes_1998b }],
    ],
  },
] as const satisfies readonly {
  labelKey: TranslationKey;
  formats: readonly (readonly [InvoiceExportFormat, FormatLabel])[];
}[];

// Every format the endpoint accepts has an entry in the menu.
true satisfies Exclude<
  InvoiceExportFormat,
  (typeof FORMAT_GROUPS)[number]["formats"][number][0]
> extends never
  ? true
  : never;

type InvoiceExportMenuProps = {
  grant: BillingReadGrant;
  workspaceId: string;
  /** Export just this invoice; omit to export every issued invoice. */
  invoiceId?: string;
  /** `quiet` stands among a toolbar's other quiet actions. */
  emphasis?: "default" | "quiet";
};

type InvoiceExportOptions = Pick<
  InvoiceExportMenuProps,
  "invoiceId" | "workspaceId"
>;

/** Downloads the chosen format; a failure says so in a toast. */
export const useInvoiceExport = ({
  invoiceId,
  workspaceId,
}: InvoiceExportOptions) => {
  const t = useTranslations();
  const messageLocale = useMessageLocale();
  const analytics = useAnalytics();
  const refusal = useInvoiceXmlRefusal(
    JSON.stringify([workspaceId, invoiceId]),
  );
  const mutation = useMutation({
    mutationFn: async (format: InvoiceExportFormat) => {
      const response = await api
        .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .export.post(
          {
            format,
            ...(invoiceId === undefined
              ? {}
              : { invoiceIds: [toSafeId<"invoice">(invoiceId)] }),
          },
          { headers: { "Accept-Language": messageLocale } },
        );
      if (!refusal.review(response.error)) {
        downloadInvoiceFile(unwrapApiResponse(response).downloadUrl);
      }
    },
    onError: (error, format) => {
      analytics.captureError(error, {
        fingerprintKey: "InvoiceExportMenu:failure",
        scope: { type: "handler", handlerId: `invoice-export.${format}` },
      });
      notifyUserError(error, t("workspaces.views.exportFailed"));
    },
  });
  return {
    isPending: mutation.isPending,
    mutate: mutation.mutate,
    dialog: refusal.dialog,
  };
};

const ExportFormatItems = ({
  exportFile,
}: {
  exportFile: ReturnType<typeof useInvoiceExport>;
}) => {
  const t = useTranslations();
  return FORMAT_GROUPS.map((group, index) => (
    <MenuGroup key={group.labelKey}>
      {index > 0 && <MenuSeparator />}
      <MenuGroupLabel>{t(group.labelKey)}</MenuGroupLabel>
      {group.formats.map(([format, label]) => (
        <MenuItem
          disabled={exportFile.isPending}
          key={format}
          onClick={() => exportFile.mutate(format)}
        >
          {typeof label === "string" ? t(label) : label.name}
        </MenuItem>
      ))}
    </MenuGroup>
  ));
};

/** The same formats as a branch of the invoice's own menu. */
export const InvoiceExportSubmenu = ({
  exportFile,
}: {
  exportFile: ReturnType<typeof useInvoiceExport>;
}) => {
  const t = useTranslations();
  return (
    <MenuSub>
      <MenuSubTrigger>{t("clauses.export")}</MenuSubTrigger>
      <MenuSubPopup>
        <ExportFormatItems exportFile={exportFile} />
      </MenuSubPopup>
    </MenuSub>
  );
};

/** Downloads issued invoices as a spreadsheet or an accounting import file. */
export const InvoiceExportMenu = ({
  grant,
  workspaceId,
  invoiceId,
  emphasis = "default",
}: InvoiceExportMenuProps) => {
  const t = useTranslations();
  const [monthlyOpen, setMonthlyOpen] = useState(false);
  const exportFile = useInvoiceExport({
    workspaceId,
    ...(invoiceId === undefined ? {} : { invoiceId }),
  });

  return (
    <>
      {exportFile.dialog}
      <Menu>
        <MenuTrigger
          render={
            <InvoiceActionButton
              aria-busy={exportFile.isPending}
              aria-label={t("clauses.export")}
              disabled={exportFile.isPending}
              disabledReason={t("common.preparing")}
              size="sm"
              variant={emphasis === "quiet" ? "ghost" : "outline"}
            />
          }
        >
          {exportFile.isPending ? (
            <Loader label={t("billing.invoices.export.exporting")} size="sm" />
          ) : (
            <DownloadIcon className="size-3.5" />
          )}
          {/* In a toolbar with no room for it, the icon stands for the name. */}
          <span className="@max-4xl/collection-toolbar:hidden">
            {t("clauses.export")}
          </span>
        </MenuTrigger>
        <MenuPopup className="min-w-64">
          {invoiceId === undefined && (
            <>
              <MenuItem onClick={() => setMonthlyOpen(true)}>
                {t("billing.accountant.title")}
              </MenuItem>
              <MenuSeparator />
            </>
          )}
          <ExportFormatItems exportFile={exportFile} />
        </MenuPopup>
      </Menu>
      {monthlyOpen && (
        <MonthlyReportDialog
          grant={grant}
          onClose={() => setMonthlyOpen(false)}
        />
      )}
    </>
  );
};
