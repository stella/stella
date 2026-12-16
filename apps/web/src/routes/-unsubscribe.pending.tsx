import type { ReactNode } from "react";

import { ButtonFace, FaceLabelPending } from "@stll/ui/control-face";
import {
  Frame,
  FrameDescription,
  FrameHeader,
  FramePanel,
  FrameTitle,
} from "@stll/ui/frame";

import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

type UnsubscribeQuestionProps = {
  title: ReactNode;
  description: ReactNode;
  primaryAction: ReactNode;
  secondaryAction: ReactNode;
  settingsLink: ReactNode;
};

/** The question, as the sign-in frame's other cards ask theirs. */
export const UnsubscribeQuestion = ({
  title,
  description,
  primaryAction,
  secondaryAction,
  settingsLink,
}: UnsubscribeQuestionProps) => (
  <Frame className="w-full max-w-sm">
    <FrameHeader>
      <FrameTitle>{title}</FrameTitle>
      <FrameDescription className="min-h-[2lh]">{description}</FrameDescription>
    </FrameHeader>
    <FramePanel className="flex flex-col gap-2">
      {primaryAction}
      {secondaryAction}
      {settingsLink}
    </FramePanel>
  </Frame>
);

const UnsubscribeDescriptionPending = () => (
  <span aria-hidden="true" className="grid">
    <FaceLabelPending className="w-11/12" />
    <FaceLabelPending className="w-3/5" />
  </span>
);

export const UnsubscribePending = framePendingView(() => (
  <UnsubscribeQuestion
    title={
      <PendingText barClassName="w-48" id="emailUnsubscribe.confirmTitle" />
    }
    description={<UnsubscribeDescriptionPending />}
    primaryAction={
      <ButtonFace className="w-full" size="default" variant="default">
        <PendingText barClassName="w-24" id="emailUnsubscribe.confirmAction" />
      </ButtonFace>
    }
    secondaryAction={
      <ButtonFace className="w-full" size="default" variant="outline">
        <PendingText
          barClassName="w-28"
          id="emailUnsubscribe.confirmAllAction"
        />
      </ButtonFace>
    }
    settingsLink={
      <ButtonFace className="w-full" size="default" variant="ghost">
        <PendingText barClassName="w-24" id="capabilityActions.openSettings" />
      </ButtonFace>
    }
  />
));
