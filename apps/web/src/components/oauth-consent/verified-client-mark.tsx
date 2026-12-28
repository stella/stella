import { panic } from "better-result";

import type { VerifiedOAuthClientBrand } from "@stll/api-contract";
import { ClaudeLogoIcon, OpenAILogoIcon } from "@stll/ui/brand-icons";
import { cn } from "@stll/ui/utils";

import { StellaMark } from "@/components/stella-mark";

const MARK_SLOT = "verified-client-mark";

/**
 * The publisher's own mark for a verified client, unchanged and never mirrored
 * under RTL.
 */
export const VerifiedClientMark = ({
  brand,
  className,
}: {
  brand: VerifiedOAuthClientBrand;
  className?: string;
}) => {
  switch (brand) {
    case "claude":
    case "claude_code":
      return <ClaudeLogoIcon className={className} data-slot={MARK_SLOT} />;
    case "chatgpt":
    case "codex":
      return (
        <OpenAILogoIcon
          className={cn("text-foreground", className)}
          data-slot={MARK_SLOT}
        />
      );
    case "stella":
    case "stella_ios":
    case "stella_cli":
    case "stella_outlook":
      return <StellaMark className={className} />;
    default:
      brand satisfies never;
      return panic("Unhandled verified client brand");
  }
};
