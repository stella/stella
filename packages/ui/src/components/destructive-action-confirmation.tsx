"use client";

import * as React from "react";

import { useComposedRefs } from "../effects/refs";
import {
  destructiveConfirmationState,
  textToType,
} from "../lib/destructive-confirmation";
import { cn } from "../lib/utils";
import { DialogCopyContext } from "./dialog-context";
import { Field, FieldDescription, FieldLabel } from "./field";
import { Input } from "./input";
import type { InputProps } from "./input";

type DestructiveActionConfirmationProps = Omit<
  InputProps,
  "onChange" | "type" | "value"
> & {
  confirmation: string;
  description?: React.ReactNode;
  fieldClassName?: string;
  inputClassName?: string;
  label: React.ReactNode;
  onValueChange: (value: string) => void;
  /** Whether the text to type stands here or in the dialog's title. */
  phrase?: "shown" | "in-title" | undefined;
  value: string;
};

const DestructiveActionConfirmation = ({
  className,
  confirmation,
  description,
  fieldClassName,
  inputClassName,
  label,
  onValueChange,
  phrase = "shown",
  ref,
  value,
  ...props
}: DestructiveActionConfirmationProps) => {
  const phraseId = React.useId();
  const field = React.useRef<HTMLInputElement>(null);
  const fieldRef = useComposedRefs(field, ref);
  const { confirmed, invalid } = destructiveConfirmationState({
    confirmation,
    value,
  });

  return (
    <Field className={fieldClassName} data-confirmed={confirmed || undefined}>
      <FieldLabel>{label}</FieldLabel>
      {description !== undefined ? (
        <FieldDescription>{description}</FieldDescription>
      ) : null}
      {phrase === "shown" ? (
        <div className="flex max-w-full items-center gap-1">
          <code
            className={cn(
              "bg-muted text-foreground min-w-0 rounded-md border px-2 py-1 font-mono text-xs wrap-anywhere",
              className,
            )}
            data-slot="destructive-action-confirmation-phrase"
            id={phraseId}
          >
            {confirmation}
          </code>
          <PhraseCopy
            // Another text has not been copied yet.
            key={confirmation}
            describedBy={phraseId}
            // Paste works at once.
            onCopied={() => {
              field.current?.focus();
            }}
            text={textToType(confirmation)}
          />
        </div>
      ) : null}
      <Input
        aria-invalid={invalid || undefined}
        autoCapitalize="none"
        autoComplete="off"
        className={inputClassName}
        data-slot="destructive-action-confirmation-input"
        spellCheck={false}
        {...props}
        // After the spread on purpose: the props type omits these three so the
        // field stays controlled by `value`/`onValueChange`, but an omit only
        // rejects a literal attribute. A props object typed wider stays
        // assignable and carries them through the spread, which would replace
        // the confirmation handler or the compared value.
        onChange={(event) => {
          onValueChange(event.currentTarget.value);
        }}
        ref={fieldRef}
        type="text"
        value={value}
      />
    </Field>
  );
};

/** The app's own Copy control, as this place wants it to look. */
const PhraseCopy = ({
  describedBy,
  onCopied,
  text,
}: {
  describedBy: string;
  onCopied: () => void;
  text: string;
}) =>
  React.use(DialogCopyContext)?.({
    "aria-describedby": describedBy,
    className: "shrink-0",
    iconOnly: true,
    onCopied,
    size: "icon-sm",
    text,
    variant: "ghost",
  }) ?? null;

function useDestructiveActionConfirmation(confirmation: string) {
  const [value, setValue] = React.useState("");
  const { confirmed } = destructiveConfirmationState({ confirmation, value });

  return {
    confirmed,
    onValueChange: setValue,
    reset: () => {
      setValue("");
    },
    value,
  };
}

export { DestructiveActionConfirmation, useDestructiveActionConfirmation };
