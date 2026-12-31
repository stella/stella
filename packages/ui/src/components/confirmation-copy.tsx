"use client";

import * as React from "react";

import { useIsMounted } from "../effects/effects";
import { DialogCopyContext } from "./dialog-context";

type ConfirmationCopyProps = {
  /** The id of the element that shows the text. */
  describedBy: string;
  /** Takes the focus after a copy, so paste works at once. */
  field: React.RefObject<HTMLInputElement | null>;
  text: string;
};

/** The app's own Copy control beside the text a person types to confirm. */
export const ConfirmationCopy = ({
  describedBy,
  field,
  text,
}: ConfirmationCopyProps) => {
  const isMounted = useIsMounted();
  const renderCopy = React.use(DialogCopyContext);
  return (
    renderCopy?.({
      "aria-describedby": describedBy,
      className: "shrink-0",
      iconOnly: true,
      onCopied: () => {
        // The clipboard can answer after the text to type has changed.
        if (isMounted()) {
          field.current?.focus();
        }
      },
      size: "icon-xs",
      text,
      variant: "ghost",
    }) ?? null
  );
};
