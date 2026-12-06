export type SbirkaSha256Hex = (input: string | Uint8Array) => string;

export type SbirkaFiling = {
  id: string;
  reference: string;
  types: string[];
  /** The register's free-text remark beside the types, such as the format. */
  note: string | null;
  /** A date printed by the register, in ISO calendar format. */
  createdOn: string | null;
  receivedOn: string | null;
  filedOn: string | null;
  pages: number | null;
  hasDigitalCopy: boolean;
  sourceUrl: string;
};

export type SbirkaAttachment = {
  id: string;
  filename: string;
  pages: number | null;
  advertisedSizeBytes: number | null;
  /** Short-lived download link, for transport only. Persist the filing URL. */
  downloadUrl: string;
};

export type SbirkaFilingDetail = {
  id: string;
  reference: string;
  sourceUrl: string;
  attachments: SbirkaAttachment[];
};

export type SbirkaDownload = {
  bytes: Uint8Array<ArrayBuffer>;
  filename: string;
  contentType: "application/pdf" | "application/xhtml+xml";
  sha256: string;
  retrievedAt: string;
};
