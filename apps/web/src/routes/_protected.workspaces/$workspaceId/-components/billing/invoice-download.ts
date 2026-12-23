import { toBrowserApiUrl } from "@/lib/api-origins";

// Product and standard names read the same in every language.
export const PRODUCT_NAMES = {
  pohoda: "POHODA (XML)",
  money_s3: "Money S3 (XML)",
  flexibee: "ABRA Flexi (XML)",
  ledes_1998b: "LEDES 1998B",
  ubl: "UBL 2.1 (EN 16931)",
} as const;

export const downloadInvoiceFile = (downloadUrl: string) => {
  const link = document.createElement("a");
  link.href = toBrowserApiUrl(downloadUrl);
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
};
