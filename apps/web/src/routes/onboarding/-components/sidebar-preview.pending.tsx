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

export const OnboardingSidebarFrame = ({
  children,
  wordmark,
  organization,
  matter,
  label = pendingLabel,
  navLabel = pendingNavLabel,
  chatActive = false,
  searchHint,
}: {
  children?: ReactNode;
  wordmark?: ReactNode;
  organization?: ReactNode;
  matter?: ReactNode;
  label?: (id: SidebarLabel) => ReactNode;
  navLabel?: (id: SidebarLabel) => ReactNode;
  chatActive?: boolean;
  searchHint?: ReactNode;
}) => (
  <SidebarPreviewFrame
    active={chatActive ? "chat" : "matters"}
    labels={{
      chat: navLabel("navigation.chat"),
      library: navLabel("navigation.knowledge"),
      matters: navLabel("common.matters"),
      search: navLabel("navigation.search"),
    }}
    matters={matter}
    mattersHeading={label("common.matters")}
    organization={
      organization ?? (
        <div className="text-muted-foreground text-sm font-medium">
          {label("onboarding.orgNameLabel")}
        </div>
      )
    }
    searchHint={searchHint}
    wordmark={wordmark}
  >
    {children}
  </SidebarPreviewFrame>
);
