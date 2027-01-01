import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  fetchPrintPdf,
  printPdfBuffer,
} from "@/components/pdf/peek/peek-pdf-print";
import { useAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";

type UsePrintFileOptions = {
  fieldId: string;
  pdfDownloadField?: (() => Promise<string | null>) | undefined;
  workspaceId: string;
};

/** Prints the open file through its PDF. */
export const usePrintFile = ({
  fieldId,
  workspaceId,
  pdfDownloadField,
}: UsePrintFileOptions) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const [isPrinting, setIsPrinting] = useState(false);

  const handlePrint = async () => {
    if (fieldId.length === 0 || isPrinting) {
      return;
    }

    setIsPrinting(true);
    const printed = await Result.tryPromise({
      try: async () => {
        const saved = pdfDownloadField ? await pdfDownloadField() : fieldId;
        if (saved !== null) {
          await printPdfBuffer(
            await fetchPrintPdf({ workspaceId, fieldId: saved }),
          );
        }
      },
      catch: (cause) => cause,
    });
    setIsPrinting(false);
    if (Result.isError(printed)) {
      analytics.captureError(printed.error, {
        fingerprintKey: "usePrintFile:failure",
        scope: {
          type: "handler",
          handlerId: "usePrintFile:failure",
        },
      });
      notifyUserError(printed.error, t("errors.printFailed"));
    }
  };

  return {
    isPrinting,
    print: () => {
      detached(handlePrint(), "print-file.print");
    },
  };
};
