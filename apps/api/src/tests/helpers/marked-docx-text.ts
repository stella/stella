/**
 * Stored text of a DOCX file as extraction wrote it until 8 July 2026, with its
 * tracked changes and comments in tags, and the wording a reader gets from it.
 */
export const MARKED_DOCX_TEXT = {
  stored:
    'Pay in <review-delete author="Author A" initials="AA" date="2026-05-07">ten</review-delete><review-insert author="Author B" initials="AB" date="2026-05-08">twelve</review-insert> instalments<review-comment author="Reviewer" initials="RV" date="2026-05-09" status="open" thread="root">confirm gross-up</review-comment>.',
  accepted: "Pay in twelve instalments.",
} as const;

/** A row written before its source was recorded, the only kind with tags. */
export const WITHOUT_RECORDED_SOURCE = {
  sourceEntityVersionId: null,
  sourceFieldId: null,
  sourceFileId: null,
  sourceSha256Hex: null,
} as const;
