import { DocumentRailReference } from "@stll/ui/document-identity-badge";

import type { CaseDecisionViewPayload } from "@/components/inspector/case-decision-view";
import type { InspectorRailIconProps } from "@/components/inspector/view-registry";

export const CaseDecisionRailIcon = ({
  tab,
}: InspectorRailIconProps<CaseDecisionViewPayload>) => (
  <DocumentRailReference
    identity={{ kind: "caseNumber", caseNumber: tab.payload.caseNumber }}
  />
);
