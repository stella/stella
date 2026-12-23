import { toBrowserApiUrl } from "@/lib/api-origins";

/** Saves the stored file a download link opens. */
export const downloadApiFile = (downloadUrl: string) => {
  const link = document.createElement("a");
  link.href = toBrowserApiUrl(downloadUrl);
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
};
