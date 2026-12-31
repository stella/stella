import type { Page } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };

/** What the field is called where the dialog's title holds the text to type. */
const FIELD_LABELS = {
  matter: messages.workspaces.deleteMatter.typeName,
  member: messages.organization.members.typeNameToConfirm,
  name: messages.common.typeNameToConfirm,
} as const;

type TypedConfirmationOptions = {
  /** The confirming button's exact name. */
  action: string;
  page: Page;
  /** What the person types. */
  text: string;
} & (
  | { field: keyof typeof FIELD_LABELS }
  /** A fixed word stands in the field's label, under a question of its own. */
  | { field: "fixed-word"; question: string }
);

/** The dialog that deletes or removes something once its name is typed. */
export const typedConfirmation = ({
  action,
  page,
  text,
  ...asked
}: TypedConfirmationOptions) => {
  const isFixedWord = asked.field === "fixed-word";
  const dialog = page.getByRole("alertdialog", {
    name: isFixedWord ? asked.question : text,
  });
  return {
    confirm: dialog.getByRole("button", { name: action, exact: true }),
    dialog,
    field: dialog.getByRole(
      "textbox",
      isFixedWord
        ? { name: text }
        : { name: FIELD_LABELS[asked.field], exact: true },
    ),
  };
};
