import type { ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";

import {
  SignInChoices,
  SignInHeading,
  SignInStepShell,
} from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

type UnsubscribeQuestionProps = {
  title: ReactNode;
  description: ReactNode;
  primaryAction: ReactNode;
  secondaryAction: ReactNode;
  settingsLink: ReactNode;
};

/** The question: one main answer, the wider one and the settings under it. */
export const UnsubscribeQuestion = ({
  title,
  description,
  primaryAction,
  secondaryAction,
  settingsLink,
}: UnsubscribeQuestionProps) => (
  <SignInStepShell
    heading={
      <SignInHeading
        line={description}
        lineState="visible-reserved"
        title={title}
      />
    }
  >
    {primaryAction}
    <SignInChoices>
      {secondaryAction}
      {settingsLink}
    </SignInChoices>
  </SignInStepShell>
);

export const UnsubscribePending = framePendingView(() => (
  <UnsubscribeQuestion
    title={
      <PendingText barClassName="w-48" id="emailUnsubscribe.confirmTitle" />
    }
    description={
      <PendingText barClassName="w-72" id="emailUnsubscribe.confirmBody" />
    }
    primaryAction={
      <ButtonFace className="w-full" size="lg" variant="default">
        <PendingText barClassName="w-24" id="emailUnsubscribe.confirmAction" />
      </ButtonFace>
    }
    secondaryAction={
      <ButtonFace size="default" variant="ghost">
        <PendingText
          barClassName="w-28"
          id="emailUnsubscribe.confirmAllAction"
        />
      </ButtonFace>
    }
    settingsLink={
      <ButtonFace size="default" variant="ghost">
        <PendingText barClassName="w-24" id="capabilityActions.openSettings" />
      </ButtonFace>
    }
  />
));
