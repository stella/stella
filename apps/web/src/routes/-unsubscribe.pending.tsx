import type { PropsWithChildren } from "react";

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

/** The page's column, around the question or its outcome. */
export const UnsubscribeShell = ({ children }: PropsWithChildren) => (
  <div className="flex min-h-full flex-1 justify-center px-4 py-10">
    <div className="w-full max-w-xl">{children}</div>
  </div>
);

export const UnsubscribePending = framePendingView(() => (
  <UnsubscribeShell>
    <Frame>
      <FrameHeader>
        <FrameTitle>
          <FaceLabelPending className="w-56" />
        </FrameTitle>
        <FrameDescription>
          <FaceLabelPending className="w-full max-w-md" />
        </FrameDescription>
      </FrameHeader>
      <FramePanel className="flex flex-wrap gap-2">
        <ButtonFace size="default" variant="default">
          <PendingText
            barClassName="w-24"
            id="emailUnsubscribe.confirmAction"
          />
        </ButtonFace>
        <ButtonFace size="default" variant="outline">
          <PendingText
            barClassName="w-24"
            id="capabilityActions.openSettings"
          />
        </ButtonFace>
      </FramePanel>
    </Frame>
  </UnsubscribeShell>
));
