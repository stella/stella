import { ButtonFace } from "@stll/ui/control-face";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";

/** `OpenOriginalButton` in a page's top row before its document is read. */
export const OpenOriginalButtonPending = ({
  className,
}: {
  className?: string | undefined;
}) => (
  <ButtonFace className={className} size="icon-sm" variant="ghost">
    <LeavesAppMark className="size-4" />
  </ButtonFace>
);
