import { InboxIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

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
  INBOX_SIGNAL_VIEW,
  isInboxSignalViewPayload,
} from "@/features/inbox/signal-inspector.logic";
import type { InboxSignalViewPayload } from "@/features/inbox/signal-inspector.logic";

// The feed registers the kind on load; the evidence view itself arrives
// with the first card a reader opens.
const LazySignalInspectorView = inspectorViewPart(async () => {
  const module =
    await import("@/features/inbox/components/signal-inspector-view");
  return { default: module.SignalInspectorView };
});

const SignalRailIcon = ({
  active,
}: InspectorRailIconProps<InboxSignalViewPayload>) => (
  <InboxIcon className={cn("size-3.5", !active && "opacity-70")} />
);

const SignalView = (
  props: InspectorViewRenderProps<InboxSignalViewPayload>,
) => <LazySignalInspectorView {...props} />;

registerInspectorView<InboxSignalViewPayload>({
  type: INBOX_SIGNAL_VIEW,
  audience: INSPECTOR_VIEW_AUDIENCE.member,
  render: SignalView,
  railIcon: SignalRailIcon,
  validate: isInboxSignalViewPayload,
  ariaLabel: (tab) => tab.label,
});
