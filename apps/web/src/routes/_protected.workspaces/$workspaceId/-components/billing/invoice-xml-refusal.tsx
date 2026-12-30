import { useState } from "react";

import { useTranslations } from "use-intl";
import * as v from "valibot";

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

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import type { ToAPIErrorProps } from "@/lib/errors/api";

const refusal = v.object({
  blockedInvoiceNumbers: v.pipe(
    v.array(v.pipe(v.string(), v.nonEmpty())),
    v.nonEmpty(),
  ),
  code: v.literal("invoice_report_import_unsupported"),
});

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
    numbers: string[];
  } | null>(null);
  const review = (error: ToAPIErrorProps | null) => {
    if (error?.status !== 409) {
      return false;
    }
    const parsed = v.safeParse(refusal, error.value);
    if (!parsed.success) {
      return false;
    }
    setBlocked({ key, numbers: parsed.output.blockedInvoiceNumbers });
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
              <p className="wrap-break-word whitespace-pre-wrap" dir="auto">
                {blocked.numbers.join("\n")}
              </p>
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
