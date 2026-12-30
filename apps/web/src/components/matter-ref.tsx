import { Link } from "@tanstack/react-router";

import { UserText } from "@stll/ui/bidi-text";
import { MatterIcon, type MatterIdentity } from "@stll/ui/matter-icon";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

/** Inline matter references always show the tile and name inside the link. */
export const MatterRef = ({
  matter,
  className,
  nameClassName,
  iconClassName,
  onKeyDown,
  draggable,
  onClick,
}: MatterRefProps) => (
  <Link
    className={cn(
      "inline-flex max-w-full min-w-0 items-center gap-1.5",
      className,
    )}
    draggable={draggable}
    onClick={onClick}
    onKeyDown={onKeyDown}
    params={{ workspaceId: matter.id }}
    to="/workspaces/$workspaceId"
  >
    <MatterIcon
      className={cn("size-4 shrink-0", iconClassName)}
      matter={matter}
    />
    <TruncatedText
      className={cn("min-w-0", nameClassName)}
      render={<UserText />}
    >
      {matter.name}
    </TruncatedText>
  </Link>
);

type MatterRefProps = {
  matter: MatterIdentity;
  className?: string;
  nameClassName?: string;
  iconClassName?: string;
  onKeyDown?: React.KeyboardEventHandler<HTMLAnchorElement>;
  draggable?: React.ComponentPropsWithoutRef<"a">["draggable"];
  onClick?: React.MouseEventHandler<HTMLAnchorElement>;
  children?: never;
};
