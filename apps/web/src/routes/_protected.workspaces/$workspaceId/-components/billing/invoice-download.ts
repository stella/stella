import { toBrowserApiUrl } from "@/lib/api-origins";
import { openDownload } from "@/lib/files/open-download";

export const downloadInvoiceFile = (downloadUrl: string) => {
  openDownload(toBrowserApiUrl(downloadUrl));
};
