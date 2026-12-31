import { pageStays } from "@/lib/account/page-stays";

/** Hands the browser a link whose answer it saves as a file. */
export const openDownload = (href: string): void => {
  const link = document.createElement("a");
  link.href = href;
  link.rel = "noopener";
  document.body.append(link);
  pageStays("download");
  link.click();
  link.remove();
};
