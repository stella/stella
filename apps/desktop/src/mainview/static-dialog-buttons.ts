import {
  BUTTON_BASE_CLASS,
  BUTTON_SIZE_CLASS_NAMES,
  BUTTON_VARIANT_CLASS_NAMES,
} from "@stll/ui/button-classes";

/** Gives a plain dialog's button the shared button's look, by the variant
 *  its `data-variant` names. */
export const styleDialogButton = (button: HTMLButtonElement) => {
  const variant =
    button.dataset["variant"] === "primary" ? "default" : "outline";
  button.className = [
    BUTTON_BASE_CLASS,
    BUTTON_SIZE_CLASS_NAMES.default,
    BUTTON_VARIANT_CLASS_NAMES[variant],
  ].join(" ");
};

export const styleDialogButtons = () => {
  for (const button of document.querySelectorAll("button")) {
    styleDialogButton(button);
  }
};
