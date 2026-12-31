import { CASE_DECISION_DETAILS_VIEW } from "@/components/inspector/case-decision-details-view";
import { isCaseDecisionViewPayload } from "@/components/inspector/case-decision-view";
import type { CaseDecisionViewPayload } from "@/components/inspector/case-decision-view";
import { inspectorViewPart } from "@/components/inspector/inspector-view-part";
import {
  INSPECTOR_VIEW_AUDIENCE,
  registerInspectorView,
} from "@/components/inspector/view-registry";
import type { InspectorViewRenderProps } from "@/components/inspector/view-registry";
import { CaseDecisionDetailsRailIcon } from "@/features/case-law/components/case-decision-rail-icon-lazy";

const LazyCaseDecisionDetailsInspectorView = inspectorViewPart(async () => {
  const module =
    await import("@/features/case-law/components/case-decision-details-inspector-view");
  return { default: module.CaseDecisionDetailsInspectorView };
});

const CaseDecisionDetailsView = (
  props: InspectorViewRenderProps<CaseDecisionViewPayload>,
) => <LazyCaseDecisionDetailsInspectorView {...props} />;

registerInspectorView<CaseDecisionViewPayload>({
  type: CASE_DECISION_DETAILS_VIEW,
  audience: INSPECTOR_VIEW_AUDIENCE.public,
  render: CaseDecisionDetailsView,
  railIcon: CaseDecisionDetailsRailIcon,
  // Same court chip as the decision's own tab, so the same exemption.
  railIconInactive: "legible",
  validate: isCaseDecisionViewPayload,
  ariaLabel: (tab) => tab.label,
});
