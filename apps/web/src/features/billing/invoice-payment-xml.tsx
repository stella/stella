import { useTranslations } from "use-intl";

import { DottedDetail } from "@stll/ui/dotted-detail";

import { PAYMENT_XML_RESTRICTIONS } from "@/features/billing/invoice-export-formats";

export const InvoicePaymentXml = ({ label }: { label?: string }) => {
  const text = useTranslations();
  const title = text("billing.invoiceComposer.xmlFormats");
  return (
    <DottedDetail
      structured
      title={title}
      detail={
        <div className="flex flex-col gap-2">
          <p>{text("billing.invoiceComposer.xmlChoices")}</p>
          <ul className="flex list-disc flex-col gap-1 ps-4">
            {PAYMENT_XML_RESTRICTIONS.map(({ format, message }) => (
              <li key={format}>{text(message)}</li>
            ))}
          </ul>
          <p>{text("billing.invoiceComposer.xmlAlternatives")}</p>
        </div>
      }
    >
      {label ?? title}
    </DottedDetail>
  );
};
