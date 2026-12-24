import type { ReactNode } from "react";

import { SidebarPreviewFrame } from "@stll/ui/sidebar-preview-frame";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";

import { PendingText } from "@/components/pending-text";

import { OnboardingPicture } from "./onboarding-layout.pending";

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

type SampleMatter =
  | "onboarding.scenes.matterEmployment"
  | "onboarding.scenes.matterLease"
  | "onboarding.scenes.matterShares";

/** A slot as tall as the matter that takes it. */
const pendingMatter = (_id: SampleMatter) => (
  <div className="flex h-8 items-center gap-2 px-2">
    <div className="bg-muted size-4 rounded-sm" />
    <div className="bg-muted h-3 w-24 rounded-sm" />
  </div>
);

/** The web app's sidebar, as the first step pictures it; without its content
 *  it is the picture's pending face, in the same place and size. */
export const OnboardingSidebarFrame = ({
  organization,
  matter = pendingMatter,
  label = pendingLabel,
  navLabel = pendingNavLabel,
}: {
  organization?: ReactNode;
  matter?: (id: SampleMatter) => ReactNode;
  label?: (id: SidebarLabel) => ReactNode;
  navLabel?: (id: SidebarLabel) => ReactNode;
}) => (
  <OnboardingPicture width="max-w-85">
    <SidebarPreviewFrame
      active="matters"
      labels={{
        chat: navLabel("navigation.chat"),
        library: navLabel("navigation.knowledge"),
        matters: navLabel("common.matters"),
        search: navLabel("navigation.search"),
      }}
      matters={
        <>
          {matter("onboarding.scenes.matterLease")}
          {matter("onboarding.scenes.matterShares")}
          {matter("onboarding.scenes.matterEmployment")}
        </>
      }
      mattersHeading={label("common.matters")}
      organization={
        organization ?? (
          <div className="text-muted-foreground text-sm font-medium">
            {label("onboarding.orgNameLabel")}
          </div>
        )
      }
    />
  </OnboardingPicture>
);
