import type { ReactElement } from "react";

import { TruncatedText } from "@stll/ui/truncated-text";
import type { TruncatedTextFaceProps } from "@stll/ui/truncated-text-face";
import { useIsMobile } from "@stll/ui/use-mobile";

import { PageNoticeSlot } from "./page-notice-slot";

// Only workspace text is clamped. Visitor notices wrap at every width.
const WorkspaceNoticeText = ({
  lines = 1,
  ...props
}: TruncatedTextFaceProps) => {
  const mobile = useIsMobile();
  return <TruncatedText {...props} lines={mobile ? 2 : lines} />;
};

export const WorkspaceNoticeSlot = ({
  children,
}: {
  children?: ReactElement;
}) => <PageNoticeSlot Text={WorkspaceNoticeText}>{children}</PageNoticeSlot>;
