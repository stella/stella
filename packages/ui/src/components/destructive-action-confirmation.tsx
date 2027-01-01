"use client";

import * as React from "react";

import { useMountEffect } from "../effects/effects";
import { useComposedRefs } from "../effects/refs";
import {
  destructiveConfirmationState,
  textToType,
  typingFocus,
} from "../lib/destructive-confirmation";
import { ConfirmationCopy } from "./confirmation-copy";
import { Field, FieldLabel } from "./field";
import { Input } from "./input";
import type { InputProps } from "./input";
import { TruncatedText } from "./truncated-text";

/**
 * What the person types, and so where they read it with its Copy beside it:
 * a name a person gave stands in the dialog's title, a fixed word or short
 * sentence of the app, or a count, in the field's label. Nothing else is ever
 * typed. Where all there is to show is an address, an id or a code, ask with
 * `DestructiveConfirm`.
 */
type ConfirmationPhrase = "in-title" | "in-label";

type DestructiveActionConfirmationProps = Omit<
  InputProps,
  "autoFocus" | "onChange" | "placeholder" | "type" | "value"
> & {
  /**
   * For a dialog that shows the field only at a later step: typing starts as
   * the field appears, the way `DestructiveConfirmDialog` opens.
   */
  autoFocus?: boolean;
  confirmation: string;
  label: React.ReactNode;
  onValueChange: (value: string) => void;
  phrase: ConfirmationPhrase;
  value: string;
};

const DestructiveActionConfirmation = ({
  autoFocus = false,
  confirmation,
  label,
  onValueChange,
  phrase,
  ref,
  value,
  ...props
}: DestructiveActionConfirmationProps) => {
  const labelId = React.useId();
  const field = React.useRef<HTMLInputElement>(null);
  const fieldRef = useComposedRefs(field, ref);
  useMountEffect(() => {
    if (autoFocus) {
      typingFocus(field.current)?.focus();
    }
  });
  const { confirmed, invalid } = destructiveConfirmationState({
    confirmation,
    value,
  });

  return (
    <Field data-confirmed={confirmed || undefined}>
      {/* Beside the label, not in it: the field is named by the words. */}
      <div className="max-w-full wrap-anywhere">
        <FieldLabel className="inline" id={labelId}>
          {label}
        </FieldLabel>
        {phrase === "in-label" ? (
          <>
            {" "}
            <ConfirmationCopy
              // Another text has not been copied yet.
              key={confirmation}
              describedBy={labelId}
              field={field}
              text={textToType(confirmation)}
            />
          </>
        ) : null}
      </div>
      <div className="relative w-full">
        <Input
          aria-invalid={invalid || undefined}
          autoCapitalize="none"
          autoComplete="off"
          data-slot="destructive-action-confirmation-input"
          spellCheck={false}
          {...props}
          // After the spread on purpose: the props type omits these four so the
          // field stays controlled by `value`/`onValueChange` and shows one
          // hint, but an omit only rejects a literal attribute. A props object
          // typed wider stays assignable and carries them through the spread,
          // which would replace the confirmation handler or the compared value.
          onChange={(event) => {
            onValueChange(event.currentTarget.value);
          }}
          placeholder={undefined}
          ref={fieldRef}
          type="text"
          value={value}
        />
        {value === "" ? (
          // Not the `placeholder`: a screen reader has heard the text in the
          // title or the label, and would say it again with the field.
          <span
            aria-hidden
            className="text-foreground-placeholder pointer-events-none absolute inset-0 flex items-center px-3 text-base sm:text-sm"
            data-slot="destructive-action-confirmation-hint"
          >
            <TruncatedText hint={false} render={<bdi />}>
              {textToType(confirmation)}
            </TruncatedText>
          </span>
        ) : null}
      </div>
    </Field>
  );
};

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
export type { ConfirmationPhrase };
