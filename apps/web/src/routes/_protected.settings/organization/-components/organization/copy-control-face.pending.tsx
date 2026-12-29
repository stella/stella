import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";

import { PendingText } from "@/components/pending-text";

const CopiedFace = () => (
  <ButtonFace size="sm" variant="ghost">
    {/* The glyph is `CopyButton`'s alone (it turns into a check in place), so
        the face keeps only its box. */}
    <span className="size-3.5" />
    <PendingText barClassName="w-8" id="common.copied" />
  </ButtonFace>
);

/**
 * A labelled Copy at the end of a row (`CopyControl` with
 * `labelWidth="shown"`). The room Copied needs is held before the button, not
 * after its label, so the label ends where the row's other actions do and
 * nothing beside it moves when it changes.
 */
export const CopyActionSlot = ({ children }: { children: ReactNode }) => (
  <span className="grid justify-items-end *:col-start-1 *:row-start-1">
    <span className="invisible">
      <CopiedFace />
    </span>
    {children}
  </span>
);
