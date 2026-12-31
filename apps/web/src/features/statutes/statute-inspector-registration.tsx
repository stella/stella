import { useTranslations } from "use-intl";

import { DocumentRailReference } from "@stll/ui/document-identity-badge";

import { inspectorViewPart } from "@/components/inspector/inspector-view-part";
import {
  INSPECTOR_VIEW_AUDIENCE,
  registerInspectorView,
} from "@/components/inspector/view-registry";
import type {
  InspectorRailIconProps,
  InspectorViewRenderProps,
} from "@/components/inspector/view-registry";
import {
  isStatuteViewPayload,
  STATUTE_VIEW,
} from "@/features/statutes/statute-inspector.logic";
import type { StatuteViewPayload } from "@/features/statutes/statute-inspector.logic";
import { statuteDocumentIdentity } from "@/lib/legal/statute-act-number";

// The reader registers the kind on load so a tab can be opened (and a synced
// tab recognised) immediately, while the view itself pulls the whole statute
// reader. That chunk arrives with the first act a reader opens.
const LazyStatuteInspectorView = inspectorViewPart(async () => {
  const module =
    await import("@/features/statutes/components/statute-inspector-view");
  return { default: module.StatuteInspectorView };
});

const StatuteRailIcon = ({
  tab,
}: InspectorRailIconProps<StatuteViewPayload>) => {
  const t = useTranslations();
  return (
    <DocumentRailReference
      identity={{
        ...statuteDocumentIdentity(tab.payload.eli),
        caption: t("statutes.columns.act"),
      }}
    />
  );
};

const StatuteView = (props: InspectorViewRenderProps<StatuteViewPayload>) => (
  <LazyStatuteInspectorView
    {...props}
    key={`${props.tab.id}:${props.tab.payload.findSessionId ?? props.tab.payload.searchQuery ?? ""}`}
  />
);

// An act tab outlives the decision it was opened from: a reader who follows
// the citation and comes back finds the wording where it was.
registerInspectorView<StatuteViewPayload>({
  type: STATUTE_VIEW,
  audience: INSPECTOR_VIEW_AUDIENCE.public,
  render: StatuteView,
  railIcon: StatuteRailIcon,
  railIconInactive: "legible",
  validate: isStatuteViewPayload,
  ariaLabel: (tab) => tab.label,
});
