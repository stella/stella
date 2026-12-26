import { useState } from "react";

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
  workspaceId: string;
};

/** Prints the open file through its PDF. */
export const usePrintFile = ({ fieldId, workspaceId }: UsePrintFileOptions) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const [isPrinting, setIsPrinting] = useState(false);

  const handlePrint = async () => {
    if (fieldId.length === 0 || isPrinting) {
      return;
    }

    setIsPrinting(true);
    try {
      const data = await fetchPrintPdf({ workspaceId, fieldId });
      await printPdfBuffer(data);
    } catch (error: unknown) {
      analytics.captureError(error, {
        fingerprintKey: "usePrintFile:failure",
        scope: {
          type: "handler",
          handlerId: "usePrintFile:failure",
        },
      });
      notifyUserError(error, t("errors.printFailed"));
    } finally {
      setIsPrinting(false);
    }
  };

  return {
    isPrinting,
    print: () => {
      detached(handlePrint(), "print-file.print");
    },
  };
};
