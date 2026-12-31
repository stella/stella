import type { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import type { TranslationKey } from "@/i18n/types";

import type { DocxEditModeBlockReason } from "./docx-browser-editor.logic";

/**
 * Why a change could not reach the document, in words. Total over the block
 * reasons, so a new one has to decide what the person is told. The keys are
 * listed rather than widened to `TranslationKey`: handing `t()` the whole
 * catalog union explodes the instantiation.
 */
const EDIT_MODE_BLOCKED_MESSAGES = {
  pendingCompatibility: {
    title: "folio.checkingDocxEditTitle",
    description: "folio.checkingDocxEditDescription",
  },
  unsafe: {
    title: "folio.unsupportedDocxEditTitle",
    description: "folio.unsupportedDocxEditDescription",
  },
  collaboration: {
    title: "docxReview.notApplied",
    description: "docxReview.blockedCollaboration",
  },
  readOnly: {
    title: "docxReview.notApplied",
    description: "docxReview.blockedReadOnly",
  },
  olderVersion: {
    title: "docxReview.notApplied",
    description: "docxReview.blockedOlderVersion",
  },
  opening: {
    title: "docxReview.notApplied",
    description: "docxReview.blockedOpening",
  },
  released: {
    title: "docxReview.notApplied",
    description: "folio.editSessionReleased",
  },
  reviewView: {
    title: "docxReview.notApplied",
    description: "folio.readOnlyReason.reviewDisplayMode",
  },
  unreadable: {
    title: "docxReview.notApplied",
    description: "folio.loadDocumentFailedTitle",
  },
} as const satisfies Record<
  DocxEditModeBlockReason,
  {
    title: Extract<
      TranslationKey,
      | "docxReview.notApplied"
      | "folio.checkingDocxEditTitle"
      | "folio.unsupportedDocxEditTitle"
    >;
    description:
      | Extract<
          TranslationKey,
          | "docxReview.blockedCollaboration"
          | "docxReview.blockedOlderVersion"
          | "docxReview.blockedOpening"
          | "docxReview.blockedReadOnly"
          | "folio.checkingDocxEditDescription"
          | "folio.editSessionReleased"
          | "folio.unsupportedDocxEditDescription"
        >
      // The editor's own messages, merged into the app's.
      | "folio.loadDocumentFailedTitle"
      | "folio.readOnlyReason.reviewDisplayMode";
  }
>;

/** Tells the person why their draft did not open; no change was asked for. */
export const notifyDraftNotOpened = (
  reason: DocxEditModeBlockReason,
  t: ReturnType<typeof useTranslations<never>>,
) => {
  stellaToast.add({
    type: "info",
    title: t(EDIT_MODE_BLOCKED_MESSAGES[reason].description),
  });
};

/** Tells the person why the change they asked for did not go in. */
export const notifyEditModeBlocked = (
  reason: DocxEditModeBlockReason,
  t: ReturnType<typeof useTranslations<never>>,
) => {
  const { title, description } = EDIT_MODE_BLOCKED_MESSAGES[reason];
  stellaToast.add({
    type: reason === "unsafe" ? "warning" : "info",
    title: t(title),
    description: t(description),
  });
};
