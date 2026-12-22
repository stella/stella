import type {
  DesignOptions,
  DocumentStarter,
} from "@stll/api-contract/document-design";

import type { TranslationKey } from "@/i18n/types";

type Translate = (
  key: Extract<
    TranslationKey,
    `styleSets.compose.${string}` | "common.documentTitle"
  >,
) => string;

export const canIncludeContents = ({ body, annex }: DesignOptions) =>
  body !== "blank" || annex;

export const withDocumentSections = (options: DesignOptions): DesignOptions =>
  canIncludeContents(options) ? options : { ...options, contents: false };

export const documentStarter = (
  { body, cover, contents, annex }: DesignOptions,
  t: Translate,
): DocumentStarter | undefined => {
  if (body === "blank" && !cover && !annex) {
    return undefined;
  }
  const starter: DocumentStarter = {};
  if (cover) {
    starter.cover = { title: t("common.documentTitle") };
  }
  if (contents) {
    starter.contents = {
      heading: t("styleSets.compose.contents"),
      placeholder: t("styleSets.compose.contentsPlaceholder"),
    };
  }
  switch (body) {
    case "blank":
      break;
    case "outline":
      starter.body = {
        kind: body,
        heading: t("styleSets.compose.heading"),
        subheading: t("styleSets.compose.subheading"),
        paragraph: t("styleSets.compose.paragraph"),
      };
      break;
    case "agreement":
      starter.body = {
        kind: body,
        heading: t("styleSets.compose.parties"),
        subheading: t("styleSets.compose.terms"),
        paragraph: t("styleSets.compose.paragraph"),
        signature: t("styleSets.compose.signature"),
      };
      break;
  }
  if (annex) {
    starter.annex = {
      label: t("styleSets.compose.annex"),
      heading: t("styleSets.compose.annexHeading"),
      paragraph: t("styleSets.compose.paragraph"),
    };
  }
  return starter;
};
