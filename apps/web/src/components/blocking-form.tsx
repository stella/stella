import {
  createContext,
  type ReactNode,
  type SyntheticEvent,
  useContext,
  useRef,
  useState,
} from "react";

import { DialogFormState } from "@stll/ui/dialog";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { focusDateDraft, Form, type FormProps } from "@stll/ui/form";
import { cn } from "@stll/ui/utils";

import { type SharedFlight, useSingleFlight } from "@/hooks/use-single-flight";
import { detached } from "@/lib/detached";

const SubmissionContext = createContext<ReturnType<
  typeof useSingleFlight
> | null>(null);

type SubmissionOptions = {
  busy?: boolean | undefined;
  /** For a write that must stay single after its dialog closes and reopens. */
  sharedFlight?: SharedFlight | undefined;
  /** Decline invalid input before the pending fieldset blurs the editor. */
  validate?: (() => boolean) | undefined;
  onSubmit: () => Promise<unknown>;
};

/** Explicit dialog actions and native form submits share the same lock.
 * A button-driven financial action must not become an implicit Enter submit. */
export const useBlockingSubmission = ({
  busy = false,
  sharedFlight,
  validate,
  onSubmit,
}: SubmissionOptions) => {
  const localFlight = useSingleFlight();
  const groupFlight = useContext(SubmissionContext);
  const flight = sharedFlight ?? groupFlight ?? localFlight;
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
  // A portaled picker is outside the inert fieldset. Close it when the
  // write starts and leave it closed on refusal so the draft can be corrected.
  const [openPicker, setOpenPicker] = useState<string | null>(null);
  const picker = (id: string) => ({
    disabled: pending,
    open: !pending && openPicker === id,
    onOpenChange: (open: boolean) => {
      if (pending) {
        return;
      }
      if (open) {
        setOpenPicker(id);
      } else {
        setOpenPicker((current) => (current === id ? null : current));
      }
    },
  });
  const action =
    (run: SubmissionOptions["onSubmit"]) =>
    (event: SyntheticEvent<HTMLElement>) => {
      event.preventDefault();
      event.stopPropagation();
      if (
        pending ||
        focusDateDraft(event.currentTarget.closest("form")) ||
        validate?.() === false
      ) {
        return;
      }
      const owner = event.currentTarget;
      detached(
        flight.run(async () => {
          const active = owner.ownerDocument.activeElement;
          restoreFocus.current =
            active instanceof HTMLElement && owner.contains(active)
              ? active
              : null;
          setOpenPicker(null);
          return await run();
        }),
        "blocking-form.submit",
      );
    };
  return { pending, submit: action(onSubmit), action, picker };
};

type BlockingFieldsProps = Pick<
  FormProps,
  "children" | "dirty" | "onDiscard"
> & { pending: boolean };

export const BlockingFields = ({
  pending,
  children,
  dirty = false,
  onDiscard,
}: BlockingFieldsProps) => (
  <>
    <DialogFormState dirty={dirty} submitting={pending} onDiscard={onDiscard} />
    <fieldset className="contents" disabled={pending} inert={pending}>
      {children}
    </fieldset>
  </>
);

/** Protect navigation and sibling controls from the start of validation until
 * the nested form settles, including writes that never reach the network. */
export const BlockingSubmissionGroup = ({
  children,
  owner,
}: {
  children: ReactNode;
  owner?: ReturnType<typeof useSingleFlight>;
}) => {
  const localFlight = useSingleFlight();
  const flight = owner ?? localFlight;
  return (
    <SubmissionContext value={flight}>
      <BlockingFields pending={flight.pending}>{children}</BlockingFields>
    </SubmissionContext>
  );
};

type BlockingFormProps = Pick<
  FormProps,
  "children" | "dirty" | "id" | "aria-label"
> & {
  layout?: Exclude<FormProps["layout"], "sections">;
  density?: FormProps["density"];
  width?: "auto" | "full";
} & SubmissionOptions;

/** Short writes that clear their inputs or dismiss the dialog after success.
 * The caller owns validation and user-visible mutation errors. */
export const BlockingForm = ({
  busy = false,
  sharedFlight,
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
  const { pending, submit } = useBlockingSubmission({
    busy,
    sharedFlight,
    validate,
    onSubmit,
  });
  return (
    <Form
      aria-label={label}
      className={cn(width === "auto" && "w-auto", width === "full" && "w-full")}
      id={id}
      layout={layout}
      density={density}
      dirty={dirty}
      aria-busy={pending}
      onSubmit={submit}
    >
      <BlockingFields pending={pending}>{children}</BlockingFields>
    </Form>
  );
};
