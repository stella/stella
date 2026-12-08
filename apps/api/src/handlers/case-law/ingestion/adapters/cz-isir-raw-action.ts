// parser-output-unchanged: The adapter's existing action and paragraph schemas move here unchanged.
import * as v from "valibot";

import { CZ_ISIR_DOCUMENT_REFERENCE, type CzIsirAction } from "./cz-isir-feed";

export const DOCUMENT_ID = /^\d{1,12}$/u;

/** The stored payload's parts. */
export const RAW_PART = {
  /** The action, reduced to the fields `CzIsirAction` keeps. */
  ACTION: "action",
  /** The document's paragraphs, as read from its PDF. */
  TEXT: "text",
} as const;

const nullableText = v.nullable(v.string());

/** The action as the ISIR raw envelope stores it, every field checked. */
const storedActionSchema = v.object({
  id: v.pipe(v.number(), v.integer()),
  createdAt: nullableText,
  publishedAt: nullableText,
  documentId: v.nullable(v.pipe(v.string(), v.regex(DOCUMENT_ID))),
  documentReference: v.picklist(Object.values(CZ_ISIR_DOCUMENT_REFERENCE)),
  fileMark: v.string(),
  courtCode: nullableText,
  eventType: v.pipe(v.number(), v.integer()),
  eventDescription: nullableText,
  section: nullableText,
  sectionNumber: v.nullable(v.pipe(v.number(), v.integer())),
  note: v.object({
    sideDocument: v.boolean(),
    sideEvent: v.boolean(),
    fileState: nullableText,
    finalOn: nullableText,
    cancelledAt: nullableText,
    correctedPublicationOn: nullableText,
    struckOffOn: nullableText,
  }),
});

export const isStoredAction = (value: unknown): value is CzIsirAction =>
  v.is(storedActionSchema, value);

export const isExactStoredAction = (value: unknown): value is CzIsirAction => {
  const parsed = v.safeParse(storedActionSchema, value);
  return (
    parsed.success &&
    isStoredAction(value) &&
    Object.keys(value).length === Object.keys(parsed.output).length &&
    Object.keys(value.note).length === Object.keys(parsed.output.note).length
  );
};

export const paragraphsSchema = v.array(
  v.strictObject({ text: v.string(), bold: v.boolean() }),
);
