import { toBrowserApiUrl } from "@/lib/api-origins";

export const downloadInvoiceFile = (downloadUrl: string) => {
  const link = document.createElement("a");
  link.href = toBrowserApiUrl(downloadUrl);
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
};
