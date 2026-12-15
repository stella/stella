import { useMutation } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";

import { useFormattingLocale } from "@/i18n/formatting-context";
import { useMessageLocale } from "@/i18n/message-locale";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { fetchDeliveredFile } from "@/lib/files/storage-fetch";
import { toSafeId } from "@/lib/safe-id";
import { downloadFile } from "@/lib/utils";

const PDF_EXPORT_TIMEOUT_MS = 60_000;

type InvoicePdfDownloadButtonProps = {
  workspaceId: string;
  invoiceId: string;
};

export const InvoicePdfDownloadButton = ({
  workspaceId,
  invoiceId,
}: InvoicePdfDownloadButtonProps) => {
  const t = useTranslations();
  const messageLocale = useMessageLocale();
  const formattingLocale = useFormattingLocale();
  const requestPdf = async () => {
    const response = await invokeCapability(
      "invoices.pdf.export",
      async (request) =>
        api
          .invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
            invoiceId: toSafeId<"invoice">(invoiceId),
          })
          .pdf.post(
            {},
            {
              ...request,
              headers: {
                "Accept-Language": messageLocale,
                "x-stella-formatting-locale": formattingLocale,
                ...request.headers,
              },
              fetch: { signal: AbortSignal.timeout(PDF_EXPORT_TIMEOUT_MS) },
            },
          ),
    );
    return unwrapApiResponse(response);
  };
  const download = useMutation({
    mutationFn: async () => {
      const { downloadUrl, fileName } = await requestPdf();
      const file = await fetchDeliveredFile(downloadUrl);
      return file.map((blob) => downloadFile(blob, fileName));
    },
    onSuccess: (saved) => {
      if (Result.isError(saved)) {
        notifyUserError(saved.error, t("workspaces.views.exportFailed"));
      }
    },
    onError: (error) => {
      notifyUserError(error, t("workspaces.views.exportFailed"));
    },
  });

  return (
    <Button
      aria-busy={download.isPending}
      disabled={download.isPending}
      disabledReason={t("common.downloading")}
      loading={download.isPending}
      onClick={() => download.mutate()}
      size="sm"
      variant="outline"
    >
      <DownloadIcon className="size-3.5" />
      {t("templates.downloadPdf")}
    </Button>
  );
};
