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
  isProvisionViewPayload,
  PROVISION_VIEW,
} from "@/features/statutes/provision-inspector-contract";
import type { ProvisionViewPayload } from "@/features/statutes/provision-inspector-contract";
import { statuteDocumentIdentity } from "@/lib/legal/statute-act-number";

// The reader registers the kind on load so a tab can be opened (and a synced
// tab recognised) immediately, but the view itself reads case law, diffs
// versions and drives a chat composer. None of that belongs in the statute
// route's chunk, so it arrives with the first tab a reader opens.
const LazyProvisionInspectorView = inspectorViewPart(async () => {
  const module =
    await import("@/features/statutes/components/provision-inspector-view");
  return { default: module.ProvisionInspectorView };
});

const ProvisionRailIcon = ({
  tab,
}: InspectorRailIconProps<ProvisionViewPayload>) => (
  <DocumentRailReference
    identity={{
      ...statuteDocumentIdentity(tab.payload.eli),
      caption: tab.payload.provisionLabel,
    }}
  />
);

const ProvisionView = (
  props: InspectorViewRenderProps<ProvisionViewPayload>,
) => <LazyProvisionInspectorView {...props} />;

// A provision tab outlives the reader it was opened from: a reader who
// follows a citing decision and comes back finds the tab where it was.
registerInspectorView<ProvisionViewPayload>({
  type: PROVISION_VIEW,
  audience: INSPECTOR_VIEW_AUDIENCE.public,
  render: ProvisionView,
  railIcon: ProvisionRailIcon,
  railIconInactive: "legible",
  validate: isProvisionViewPayload,
  ariaLabel: (tab) => tab.label,
});
