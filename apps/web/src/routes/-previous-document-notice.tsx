import { useExternalSyncEffect } from "@stll/ui/effects";

import { selectReadyCatalog, useI18nStore } from "@/i18n/i18n-store";
import { showNoticeOfPreviousDocument } from "@/lib/account/next-document-notice";

/** Shows what the document before this one left to say, in words it has. */
export const PreviousDocumentNotice = () => {
  const isReady = useI18nStore((state) => selectReadyCatalog(state) !== null);
  useExternalSyncEffect(() => {
    if (!isReady) {
      return undefined;
    }
    // The toast manager listens only after the effects of its children.
    const frame = requestAnimationFrame(showNoticeOfPreviousDocument);
    return () => cancelAnimationFrame(frame);
  }, [isReady]);
  return null;
};
