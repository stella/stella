import { ButtonFace } from "@stll/ui/control-face";
import { ExternalLinkIcon } from "@stll/ui/icons";

/** `OpenOriginalButton` in a page's top row before its document is read. */
export const OpenOriginalButtonPending = ({
  className,
}: {
  className?: string | undefined;
}) => (
  <ButtonFace className={className} size="icon-sm" variant="ghost">
    <ExternalLinkIcon className="size-4" />
  </ButtonFace>
);
