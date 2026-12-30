type TextSignal = {
  fieldId: string;
  status: string;
  unreadPages?: readonly number[];
};

export const readableTextState = (
  signal: TextSignal | null | undefined,
  fieldId: string,
) => {
  if (!signal || signal.fieldId !== fieldId) {
    return null;
  }
  switch (signal.status) {
    case "pending":
    case "ready":
      return signal.status;
    case "partial":
      return signal.unreadPages !== undefined &&
        signal.unreadPages.length > 0 &&
        signal.unreadPages.every(
          (page) => Number.isSafeInteger(page) && page > 0,
        )
        ? "partial"
        : null;
    default:
      return null;
  }
};

// The editor also reports a compound file with an unreadable directory as
// password protected. Only the matching file's encryption flag confirms it.
export const documentFailureKey = (
  message: string,
  protectedWord: boolean,
  openingWord = false,
) => {
  if (protectedWord) {
    return "fileDetail.displayProtected";
  }
  switch (message) {
    case "DOCX file exceeds the maximum allowed size":
    case "DOCX file expands beyond the maximum allowed size":
      return "fileDetail.displayTooLarge";
    case "This file is a compound file without an encrypted OOXML package, such as a legacy binary .doc; only .docx documents open.":
      return "fileDetail.displayWrongType";
    default:
      return openingWord
        ? "fileDetail.wordOpenFailed"
        : "fileDetail.displayUnavailable";
  }
};
