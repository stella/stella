import type { ReactNode } from "react";

import { FaceLabelPending, FieldTriggerFace } from "@stll/ui/control-face";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's citation style card in its settings: one
 * line on what the style governs, over its select and an example. While the
 * organization's settings load, and in the General page's pending phase, it
 * is `OrganizationCitationStyleCardPending`: the select's trigger face and a
 * bar where the example will be.
 */

/** The card in both phases: the line over the select. */
export const OrganizationCitationStyleCardFrame = ({
  children,
}: {
  /** The select (with its hidden caption) and its example, or their faces. */
  children: ReactNode;
}) => (
  <SettingsSection>
    <SettingsPanel>
      <div className="flex flex-col gap-3">
        <p className="text-muted-foreground text-sm">
          <PendingText
            barClassName="w-80 max-w-full"
            id="settings.organization.citationStyle.description"
          />
        </p>
        {children}
      </div>
    </SettingsPanel>
  </SettingsSection>
);

/** The card while the organization's settings are on their way. */
export const OrganizationCitationStyleCardPending = () => (
  <OrganizationCitationStyleCardFrame>
    <FieldTriggerFace>
      <FaceLabelPending className="w-56" />
    </FieldTriggerFace>
    <span className="text-sm">
      <FaceLabelPending className="w-96 max-w-full" />
    </span>
  </OrganizationCitationStyleCardFrame>
);
