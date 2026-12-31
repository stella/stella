import { useTranslations } from "use-intl";

import type { InvoicePaymentInstruction } from "@stll/api-contract/billing";

export const InvoiceDraftPayment = ({
  method,
}: {
  method: InvoicePaymentInstruction | undefined;
}) => {
  const t = useTranslations("billing.invoices.payments");
  return method ? (
    <p className="text-muted-foreground text-sm">
      {t("method")} · <bdi>{t(`methods.${method}`)}</bdi>
    </p>
  ) : null;
};
