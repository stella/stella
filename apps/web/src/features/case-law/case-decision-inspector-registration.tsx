import {
  CASE_DECISION_VIEW,
  isCaseDecisionViewPayload,
} from "@/components/inspector/case-decision-view";
import type { CaseDecisionViewPayload } from "@/components/inspector/case-decision-view";
import { inspectorViewPart } from "@/components/inspector/inspector-view-part";
import {
  INSPECTOR_VIEW_AUDIENCE,
  registerInspectorView,
} from "@/components/inspector/view-registry";
import type { InspectorViewRenderProps } from "@/components/inspector/view-registry";
import { CaseDecisionRailIcon } from "@/features/case-law/components/case-decision-rail-icon-lazy";

const LazyCaseDecisionInspectorView = inspectorViewPart(async () => {
  const module =
    await import("@/features/case-law/components/case-decision-inspector-view");
  return { default: module.CaseDecisionInspectorView };
});

const CaseDecisionView = (
  props: InspectorViewRenderProps<CaseDecisionViewPayload>,
) => (
  <LazyCaseDecisionInspectorView
    key={`${props.tab.id}:${props.tab.payload.findSessionId ?? props.tab.payload.searchQuery ?? ""}`}
    {...props}
  />
);

registerInspectorView<CaseDecisionViewPayload>({
  type: CASE_DECISION_VIEW,
  audience: INSPECTOR_VIEW_AUDIENCE.public,
  render: CaseDecisionView,
  railIcon: CaseDecisionRailIcon,
  // The rail icon is the case number in small type, like a statute's: the
  // inactive fade would take it under the contrast floor.
  railIconInactive: "legible",
  validate: isCaseDecisionViewPayload,
  ariaLabel: (tab) => tab.label,
});
