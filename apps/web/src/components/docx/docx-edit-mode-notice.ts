import { stellaToast } from "@stll/ui/toast";

import { getTranslator } from "@/i18n/i18n-store";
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
  opening: {
    title: "docxReview.notApplied",
    description: "docxReview.blockedOpening",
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
    description: Extract<
      TranslationKey,
      | "docxReview.blockedCollaboration"
      | "docxReview.blockedOpening"
      | "docxReview.blockedReadOnly"
      | "folio.checkingDocxEditDescription"
      | "folio.unsupportedDocxEditDescription"
    >;
  }
>;

/** Tells the person why the change they asked for did not go in. */
export const notifyEditModeBlocked = (reason: DocxEditModeBlockReason) => {
  const t = getTranslator();
  const { title, description } = EDIT_MODE_BLOCKED_MESSAGES[reason];
  stellaToast.add({
    type: reason === "unsafe" ? "warning" : "info",
    title: t(title),
    description: t(description),
  });
};
