/** Why a download was not filed, beside the refusals any document write has. */
export const BROWSER_DOWNLOAD_REFUSAL_CODE = {
  /** Its bytes are not a PDF's; only PDFs are filed. */
  notPdf: "browser_download_not_pdf",
  /** The security scan refused it. */
  rejected: "browser_download_rejected",
  /** It could not be read as a PDF (damaged, say). */
  unreadable: "browser_download_unreadable",
  /** The chat's matter cannot take it now (the matter's state, its limits). */
  notStored: "browser_download_not_stored",
  /** The run or the chat it would be filed for is gone. */
  noChat: "browser_download_no_chat",
} as const;
