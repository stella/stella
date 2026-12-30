import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

const ROW_ID = "organization-citation-style";
/** Names the select by its row's title. */
export const CITATION_STYLE_LABEL_ID = settingsRowIds(ROW_ID).label;

/** The row in both phases. */
export const OrganizationCitationStyleRow = ({
  children,
  title,
  example,
}: {
  /** The select, or its face. */
  children: ReactNode;
  title?: ReactNode;
  /** An invented source in the style in use. */
  example?: ReactNode;
}) => (
  <SettingsRow
    control="value"
    footer={
      <div className="text-muted-foreground flex flex-col gap-1 text-xs">
        <span>
          <PendingText
            barClassName="w-52 max-w-full"
            id="settings.organization.citationStyle.hint"
          />
        </span>
        {/* An organization without a country has no example: its line stays,
            so the rows under it do not move. */}
        <div className="min-h-lh">{example}</div>
      </div>
    }
    id={ROW_ID}
    title={
      title ?? (
        <PendingText
          barClassName="w-24"
          id="settings.organization.citationStyle.title"
        />
      )
    }
  >
    {children}
  </SettingsRow>
);

/** The row while the organization's settings are on their way. */
export const OrganizationCitationStyleCardPending = () => (
  <OrganizationCitationStyleRow
    example={<FaceLabelPending className="w-72 max-w-full" />}
  >
    <FieldTriggerFace>
      <FaceLabelPending className="w-40" />
    </FieldTriggerFace>
  </OrganizationCitationStyleRow>
);
