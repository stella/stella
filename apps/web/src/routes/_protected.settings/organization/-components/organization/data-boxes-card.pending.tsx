import type { ReactNode } from "react";

import { ButtonFace, InputFace } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { SettingsRow } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import { cachedPracticeJurisdictions } from "@/lib/organization/cached-permissions.logic";
import {
  countryFeatureOffered,
  DATA_BOX_COUNTRIES,
} from "@/lib/organization/country-feature.logic";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";

/*
 * The organization's data boxes (`./data-boxes-card.tsx`): a row for each
 * box, then the row that adds one. The page starts with a closed fold.
 * If opened before the boxes arrive, it shows the add row's controls
 * while it waits. Every member who reaches the page may edit the boxes.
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

/** The section in the page's pending phase: only where the cached settings
 *  already say the organization gets it, so it never shows and goes again. */
export const OrganizationDataBoxesSectionPending = () => {
  const queryClient = usePendingCache();
  const offered =
    queryClient !== null &&
    countryFeatureOffered({
      countries: DATA_BOX_COUNTRIES,
      practice: cachedPracticeJurisdictions(queryClient),
      records: "pending",
    });
  return offered ? (
    <SettingsFoldPending label="settings.organization.dataBoxes.title" />
  ) : null;
};
