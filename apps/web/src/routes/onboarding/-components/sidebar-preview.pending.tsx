import type { ReactNode } from "react";

import { SidebarPreviewFrame } from "@stll/ui/sidebar-preview-frame";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";

import { PendingText } from "@/components/pending-text";

type SidebarLabel =
  | "common.matters"
  | "navigation.chat"
  | "navigation.knowledge"
  | "navigation.search"
  | "onboarding.orgNameLabel";

const pendingLabel = (id: SidebarLabel) => <PendingText id={id} />;
const pendingNavLabel = (id: SidebarLabel) => (
  <TruncatedTextFace className="flex-1">{pendingLabel(id)}</TruncatedTextFace>
);

/** The web app's sidebar, as the first step pictures it; without its content
 *  it is the picture's pending face. */
export const OnboardingSidebarFrame = ({
  organization,
  matters = null,
  label = pendingLabel,
  navLabel = pendingNavLabel,
}: {
  organization?: ReactNode;
  matters?: ReactNode;
  label?: (id: SidebarLabel) => ReactNode;
  navLabel?: (id: SidebarLabel) => ReactNode;
}) => (
  <SidebarPreviewFrame
    active="matters"
    labels={{
      chat: navLabel("navigation.chat"),
      library: navLabel("navigation.knowledge"),
      matters: navLabel("common.matters"),
      search: navLabel("navigation.search"),
    }}
    matters={matters}
    mattersHeading={label("common.matters")}
    organization={
      organization ?? (
        <div className="text-muted-foreground text-sm font-medium">
          {label("onboarding.orgNameLabel")}
        </div>
      )
    }
  />
);
