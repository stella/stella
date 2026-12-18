import { useRef } from "react";

import { DialogFormState } from "@stll/ui/dialog";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { Form, type FormProps } from "@stll/ui/form";
import { cn } from "@stll/ui/utils";

import { useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";

type BlockingFormProps = Pick<
  FormProps,
  "children" | "dirty" | "id" | "aria-label"
> & {
  layout?: Exclude<FormProps["layout"], "sections">;
  density?: FormProps["density"];
  width?: "auto" | "full";
  busy?: boolean;
  /** Decline invalid input before the pending fieldset blurs the editor. */
  validate?: () => boolean;
  onSubmit: () => Promise<unknown>;
};

/** Short writes that clear their inputs or dismiss the dialog after success.
 * The caller owns validation and user-visible mutation errors. */
export const BlockingForm = ({
  busy = false,
  validate,
  onSubmit,
  children,
  width,
  dirty = false,
  id,
  "aria-label": label,
  layout,
  density,
}: BlockingFormProps) => {
  const flight = useSingleFlight();
  const pending = busy || flight.pending;
  const restoreFocus = useRef<HTMLElement | null>(null);
  useLayoutSyncEffect(() => {
    if (pending) {
      return;
    }
    const field = restoreFocus.current;
    restoreFocus.current = null;
    // Disabling a fieldset blurs its active control. Restore keyboard entry
    // only if focus didn't move to another control during the request.
    if (
      field?.isConnected &&
      field.ownerDocument.activeElement === field.ownerDocument.body
    ) {
      field.focus({ preventScroll: true });
    }
  }, [pending]);
  return (
    <Form
      aria-label={label}
      className={cn(width === "auto" && "w-auto", width === "full" && "w-full")}
      id={id}
      layout={layout}
      density={density}
      dirty={dirty}
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (!pending && validate?.() !== false) {
          const form = event.currentTarget;
          detached(
            flight.run(async () => {
              const active = form.ownerDocument.activeElement;
              restoreFocus.current =
                active instanceof HTMLElement && form.contains(active)
                  ? active
                  : null;
              return await onSubmit();
            }),
            "blocking-form.submit",
          );
        }
      }}
    >
      {/* Form registers dirty state. This source owns only the submission lock. */}
      <DialogFormState dirty={false} submitting={pending} />
      <fieldset className="contents" disabled={pending} inert={pending}>
        {children}
      </fieldset>
    </Form>
  );
};
