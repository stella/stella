"use client";

import { Form as FormPrimitive } from "@base-ui/react/form";

import { cn } from "../lib/utils";
import { DialogFormState } from "./dialog-form-state";
import { formBoxClassName } from "./field-classes";
import type { FormArrangement } from "./field-classes";

/**
 * Errors a server returned for the last submit, keyed by each `Field`'s
 * `name`: one message or several.
 */
type FormErrors = NonNullable<FormPrimitive.Props["errors"]>;

/**
 * `className` places the form in its parent (margin, size, flex or grid item
 * placement, position); the arrangement of its children is `layout` and
 * `density` (lint: `form-layout-owner`). No `render` or `style`: either would
 * replace the form's own box.
 */
type FormProps = Omit<FormPrimitive.Props, "className" | "render" | "style"> &
  FormArrangement & {
    className?: string | undefined;
    dirty?: boolean;
    onDiscard?: (() => void) | undefined;
  };

/**
 * A form whose fields report their own errors.
 *
 * Validation, in the order a reader meets it:
 *
 * - **In the browser.** A `Field` reads its control's constraints
 *   (`required`, `type`, `pattern`, `min`/`max`, a `validate` function) and
 *   shows a `FieldError` for the ones that fail. `validationMode` stays
 *   Base UI's `onSubmit`: nothing is flagged while a person tabs through an
 *   empty form, the first submit marks every invalid field at once, and from
 *   then on each field re-validates as it changes. `onBlur` would flag a
 *   required field the moment focus passes it, before anyone tried to submit;
 *   pass it only where checking a value as soon as it is left is the point
 *   (an availability check, a long identifier).
 * - **From the server.** Pass what the server rejected as `errors`, keyed by
 *   field `name` (`{ email: "Already invited" }`). The field turns invalid,
 *   its control gets `aria-invalid`, and its `FieldError` shows the message.
 *   Base UI drops a field's server error as soon as its value changes, so a
 *   correction clears the message without a round trip. Keep the errors in
 *   state and replace them on the next submit.
 *
 * In a `FieldError`, leave `match` unset to show whichever error the field
 * has, the server's included; `match="valueMissing"` (or another validity
 * key) words one constraint in the product's voice; `match` set to `true`
 * hands visibility to the caller.
 *
 * `dirty` and `onDiscard` register the form with an enclosing `Dialog`'s
 * unsaved-changes guard.
 */
const Form = (props: FormProps) => {
  // `density` and `layout` are read through `formBoxClassName(props)`, which
  // keeps their pairing typed; neither reaches the element.
  const {
    className,
    density,
    layout,
    dirty = false,
    onDiscard,
    children,
    ...rest
  } = props;
  return (
    <FormPrimitive
      className={cn(formBoxClassName(props), className)}
      data-slot="form"
      {...rest}
      onSubmitCapture={(event) => {
        if (focusDateDraft(event.currentTarget)) {
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        rest.onSubmitCapture?.(event);
      }}
      render={undefined}
      style={undefined}
    >
      <DialogFormState dirty={dirty} onDiscard={onDiscard} />
      {children}
    </FormPrimitive>
  );
};

/** A date draft has not replaced the saved value yet. A separate action
 * button must not submit the old day behind the text still in the box. */
export const focusDateDraft = (scope: HTMLElement | null | undefined) => {
  const input = scope?.querySelector<HTMLInputElement>(
    "input[data-date-draft]:not([disabled])",
  );
  if (!input) {
    return false;
  }
  input.focus();
  return true;
};

export { Form };
export type { FormErrors, FormProps };
