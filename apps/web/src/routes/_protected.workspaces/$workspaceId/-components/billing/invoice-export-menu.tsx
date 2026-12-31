import { useState } from "react";

import { useMutation } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { InvoiceDownloadFormat } from "@stll/api-contract/invoice-report";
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

import {
  FORMAT_GROUPS,
  invoiceExportAccept,
} from "@/features/billing/invoice-export-formats";
import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { useInvoiceXmlRefusal } from "@/features/billing/invoice-xml-refusal";
import { useMessageLocale } from "@/i18n/message-locale";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { BillingReadGrant } from "@/lib/organization/permissions/permission-grant";
import { toSafeId } from "@/lib/safe-id";

import { downloadInvoiceFile } from "./invoice-download";
import { MonthlyReportDialog } from "./monthly-report-dialog";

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
  const refusal = useInvoiceXmlRefusal({
    selection: JSON.stringify([workspaceId, invoiceId]),
    description: t("billing.invoiceComposer.xmlLimits"),
  });
  const mutation = useMutation({
    mutationFn: async (format: InvoiceDownloadFormat) => {
      const response = await api
        .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .export.post(
          {
            format,
            ...(invoiceId === undefined
              ? {}
              : { invoiceIds: [toSafeId<"invoice">(invoiceId)] }),
          },
          {
            headers: {
              "Accept-Language": messageLocale,
              Accept: invoiceExportAccept(format),
            },
          },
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
