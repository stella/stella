import { useTranslations } from "use-intl";

import type { SafeErrorBody } from "@stll/api-contract/handler-refusal";
import type { BlockedInvoiceDocument } from "@stll/api-contract/invoice-report";
import { Button } from "@stll/ui/button";

import { useInvoiceXmlRefusal } from "@/features/billing/invoice-xml-refusal";
import { AuthenticatedUserProvider } from "@/lib/authenticated-user-context";

export const InvoiceXmlReviewPlayground = () => (
  <AuthenticatedUserProvider
    user={{
      activeOrganizationId: "fixture-organization",
      id: "fixture-viewer",
      email: "member@example.test",
      image: null,
      name: "Member",
      preferredName: null,
      timezoneId: "UTC",
      wordEditShortcut: null,
    }}
  >
    <Review />
  </AuthenticatedUserProvider>
);

const documents = [
  {
    invoiceId: "00000000-0000-4000-8000-000000000801",
    workspaceId: "00000000-0000-4000-8000-000000000701",
    documentType: "invoice",
    sellerName: "Alfa s.r.o.",
    reason: "reference",
    number: "001",
  },
  {
    invoiceId: "00000000-0000-4000-8000-000000000802",
    workspaceId: "00000000-0000-4000-8000-000000000702",
    documentType: "invoice",
    sellerName: "Beta s.r.o.",
    reason: "reference",
    number: "001",
  },
] satisfies BlockedInvoiceDocument[];

const blocked = {
  code: "invoice_report_import_unsupported",
  message: "Choose an export without XML.",
  blockedInvoiceDocuments: documents,
  blockedInvoiceNumbers: documents.map((document) => document.number),
} satisfies SafeErrorBody;

const Review = () => {
  const t = useTranslations();
  const { review, dialog } = useInvoiceXmlRefusal({
    selection: "2026-09",
    description: t("billing.accountant.xmlRefusal", {
      option: t("billing.accountant.noImport"),
    }),
  });
  return (
    <>
      <Button
        onClick={() => {
          review({ status: 409, value: blocked });
        }}
      >
        {t("billing.invoiceComposer.xmlBlocked")}
      </Button>
      {dialog}
    </>
  );
};
