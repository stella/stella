import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's citation style in its settings: one row with the
 * select at its end and an example in that style under it. While the
 * organization's settings load, and in the General page's pending phase, it
 * is `OrganizationCitationStyleCardPending`: the select's trigger face and a
 * bar where the example will be.
 */

const ROW_ID = "organization-citation-style";
/** Names the select by its row's title. */
export const CITATION_STYLE_LABEL_ID = settingsRowIds(ROW_ID).label;

/** The row in both phases. */
export const OrganizationCitationStyleRow = ({
  children,
  example,
}: {
  /** The select, or its face. */
  children: ReactNode;
  /** An invented source in the style in use. */
  example: ReactNode;
}) => (
  <SettingsRow
    description={
      <PendingText
        barClassName="w-56 max-w-full"
        id="settings.organization.citationStyle.description"
      />
    }
    footer={example}
    id={ROW_ID}
    title={
      <PendingText
        barClassName="w-24"
        id="settings.organization.citationStyle.title"
      />
    }
  >
    <div className="w-64 max-w-full">{children}</div>
  </SettingsRow>
);

/** The row while the organization's settings are on their way. */
export const OrganizationCitationStyleCardPending = () => (
  <OrganizationCitationStyleRow
    example={
      <span className="text-xs">
        <FaceLabelPending className="w-96 max-w-full" />
      </span>
    }
  >
    <FieldTriggerFace>
      <FaceLabelPending className="w-40" />
    </FieldTriggerFace>
  </OrganizationCitationStyleRow>
);
