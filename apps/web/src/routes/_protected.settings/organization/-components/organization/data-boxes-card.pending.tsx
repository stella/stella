import type { ReactNode } from "react";

import { ButtonFace, InputFace } from "@stll/ui/control-face";
import { PlusIcon } from "@stll/ui/icons";
import { SettingsRow } from "@stll/ui/settings";

import { usePendingCache } from "@/components/pending-cache";
import { PendingText } from "@/components/pending-text";
import type { CountryCode } from "@/lib/jurisdictions";
import { cachedPracticeJurisdictions } from "@/lib/organization/cached-permissions.logic";
import { countryFeatureOffered } from "@/lib/organization/country-feature.logic";
import { SettingsSectionPending } from "@/routes/_protected.settings/-components/settings-section.pending";

/*
 * The organization's data boxes (`./data-boxes-card.tsx`): a row for each
 * box, then the row that adds one. While the boxes load, and in the General
 * page's pending phase, it is `OrganizationDataBoxesCardPending`: the add
 * row with its controls' faces (every member who reaches the page may edit
 * the boxes). The boxes themselves join above it once they are read.
 */

/** The countries whose authorities and courts write to a data box. */
export const DATA_BOX_COUNTRIES = [
  "CZ",
] as const satisfies readonly CountryCode[];

/** The data boxes' section, in both phases. */
export const OrganizationDataBoxesSectionFrame = ({
  children,
}: {
  children: ReactNode;
}) => (
  <SettingsSectionPending
    description="settings.organization.dataBoxes.description"
    title="settings.organization.dataBoxes.title"
  >
    {children}
  </SettingsSectionPending>
);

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
    <OrganizationDataBoxesSectionFrame>
      <OrganizationDataBoxesCardPending />
    </OrganizationDataBoxesSectionFrame>
  ) : null;
};
