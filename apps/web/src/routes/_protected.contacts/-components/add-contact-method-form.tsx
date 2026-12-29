import { useFormStatus } from "react-dom";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { PlusIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";

export const AddContactMethodForm = ({
  buttonLabel,
  disabled,
  inputMode,
  label,
  maxLength,
  onClose,
  onSubmit,
  onValueChange,
  placeholder,
  type = "text",
  value,
}: {
  buttonLabel: string;
  disabled: boolean;
  inputMode?: "email" | "tel";
  label: string;
  maxLength?: number;
  /** Leaves the form: Escape, or moving on from an empty field. */
  onClose: () => void;
  onSubmit: () => void;
  onValueChange: (value: string) => void;
  placeholder: string;
  type?: "text";
  value: string;
}) => (
  <Form
    action={() => {
      onSubmit();
    }}
    density="compact"
    layout="inline"
  >
    <Input
      aria-label={label}
      // The form opens on a press that asks for it.
      autoFocus
      className="h-8 min-w-0 flex-1 text-sm"
      disabled={disabled}
      inputMode={inputMode}
      maxLength={maxLength}
      onBlur={() => {
        if (value === "") {
          onClose();
        }
      }}
      onChange={(event) => onValueChange(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onValueChange("");
          onClose();
        }
      }}
      placeholder={placeholder}
      type={type}
      value={value}
    />
    <AddContactMethodSubmitButton
      buttonLabel={buttonLabel}
      disabled={disabled}
      empty={value.trim().length === 0}
    />
  </Form>
);

const AddContactMethodSubmitButton = ({
  buttonLabel,
  disabled,
  empty,
}: {
  buttonLabel: string;
  disabled: boolean;
  empty: boolean;
}) => {
  const t = useTranslations();
  const { pending } = useFormStatus();
  return (
    <Button
      disabled={disabled || pending || empty}
      disabledReason={
        pending || disabled
          ? t("common.saving")
          : t("common.enterContactMethod")
      }
      size="sm"
      type="submit"
    >
      <PlusIcon className="size-4" />
      {buttonLabel}
    </Button>
  );
};
