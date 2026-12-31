import { LockIcon } from "@stll/ui/icons";
import {
  Tooltip as TooltipRoot,
  TooltipPopup,
  TooltipTrigger,
} from "@stll/ui/tooltip";
import { cn } from "@stll/ui/utils";

import { UserIdentityAvatar } from "@/components/user-avatar";

type ActiveEditBadgeProps = {
  name: string;
  image: string | null;
  className?: string;
};

export const ActiveEditBadge = ({
  name,
  image,
  className,
}: ActiveEditBadgeProps) => (
  <TooltipRoot>
    <TooltipTrigger
      className={cn("inline-flex items-center gap-0.5", className)}
      data-slot="active-edit-badge"
      render={<span />}
    >
      <LockIcon className="text-warning size-3" />
      <UserIdentityAvatar
        className="size-4"
        fallbackClassName="text-(length:--avatar-initials-2xs)"
        image={image}
        name={name}
      />
    </TooltipTrigger>
    <TooltipPopup>{name}</TooltipPopup>
  </TooltipRoot>
);
