import { useState } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  type InvoiceXmlRefusalReason,
  invoiceXmlRefusalSchema,
} from "@stll/api-contract/invoice-report";
import { Button } from "@stll/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";

import { INVOICE_DOCUMENT_TYPE_LABELS } from "@/components/billing/invoice-document-type";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { ToAPIErrorProps } from "@/lib/errors/api";

const reasonKey = {
  company_method: "billing.invoiceComposer.xmlCompanyMethod",
  slovak_invoice: "billing.invoiceComposer.xmlSlovakInvoice",
  number: "billing.invoiceComposer.xmlNumber",
  reference: "billing.invoiceComposer.xmlReference",
  vat_mix: "billing.invoiceComposer.xmlVatMix",
  seller_registration: "billing.invoiceComposer.xmlSellerRegistration",
} as const satisfies Record<InvoiceXmlRefusalReason, TranslationKey>;

type InvoiceXmlRefusalOptions = {
  selection: string;
  description: string;
};

/** Keep the authorized list in this view, out of error reporting and download links. */
export const useInvoiceXmlRefusal = ({
  selection,
  description,
}: InvoiceXmlRefusalOptions) => {
  const t = useTranslations();
  const { id, activeOrganizationId } = useAuthenticatedUser();
  const key = JSON.stringify([id, activeOrganizationId, selection]);
  const [blocked, setBlocked] = useState<{
    key: string;
    refusal: v.InferOutput<typeof invoiceXmlRefusalSchema>;
  } | null>(null);
  const review = (error: ToAPIErrorProps | null) => {
    if (error?.status !== 409) {
      return false;
    }
    const parsed = v.safeParse(invoiceXmlRefusalSchema, error.value);
    if (!parsed.success) {
      return false;
    }
    setBlocked({ key, refusal: parsed.output });
    return true;
  };
  return {
    review,
    dialog:
      blocked?.key === key ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              setBlocked(null);
            }
          }}
        >
          <DialogPopup>
            <DialogHeader>
              <DialogTitle>
                {t("billing.invoiceComposer.xmlBlocked")}
              </DialogTitle>
              <DialogDescription>{description}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              {blocked.refusal.blockedInvoiceDocuments ? (
                <ul className="space-y-2 wrap-break-word">
                  {blocked.refusal.blockedInvoiceDocuments.map((item) => (
                    <li key={item.invoiceId}>
                      <Link
                        className="underline underline-offset-2"
                        to="/workspaces/$workspaceId/invoices/$invoiceId"
                        params={{
                          workspaceId: item.workspaceId,
                          invoiceId: item.invoiceId,
                        }}
                        preload={false}
                      >
                        {item.sellerName && (
                          <>
                            <bdi>{item.sellerName}</bdi> ·{" "}
                          </>
                        )}
                        {t(INVOICE_DOCUMENT_TYPE_LABELS[item.documentType])}{" "}
                        <bdi>{item.number}</bdi>
                      </Link>
                      {item.reason && (
                        <p className="text-muted-foreground text-sm">
                          {t(reasonKey[item.reason])}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="wrap-break-word whitespace-pre-wrap" dir="auto">
                  {blocked.refusal.blockedInvoiceNumbers.join("\n")}
                </p>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button onClick={() => setBlocked(null)}>
                {t("common.close")}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null,
  };
};
