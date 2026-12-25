import type { ReactNode } from "react";

import { ButtonFace, InputFace } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { SettingsRow } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's data boxes (`./data-boxes-card.tsx`): a row for each
 * box, then the row that adds one. While the boxes load, and in the General
 * page's pending phase, it is `OrganizationDataBoxesCardPending`: the add
 * row with its controls' faces (every member who reaches the page may edit
 * the boxes). The boxes themselves join above it once they are read.
 */

/** The row that adds a box, in both phases. */
export const AddDataBoxRow = ({
  children,
  problem,
}: {
  /** The field and its button, or their faces. */
  children: ReactNode;
  /** Why the typed ID is not one. */
  problem?: ReactNode;
}) => (
  <SettingsRow
    control="fill"
    footer={problem}
    title={
      <PendingText
        barClassName="w-20"
        id="contacts.communication.dataBoxPlaceholder"
      />
    }
  >
    {children}
  </SettingsRow>
);

/** The add row while the organization's data boxes are on their way. */
export const OrganizationDataBoxesCardPending = () => (
  <AddDataBoxRow>
    {/* The live form's inline row. */}
    <div className="flex w-full items-center gap-2">
      <InputFace className="min-w-0 flex-1 sm:w-64 sm:flex-none">
        {null}
      </InputFace>
      <ButtonFace size="sm" variant="ghost">
        <PlusIcon />
        <PendingText barClassName="w-8" id="common.add" />
      </ButtonFace>
    </div>
  </AddDataBoxRow>
);
