import { Avatar, AvatarFallback, AvatarImage } from "@stll/ui/avatar";
import { getInitials } from "@stll/ui/initials";
import { StellaMark } from "@stll/ui/stella-mark";
import { cn } from "@stll/ui/utils";

/**
 * The linked account's picture, on General and in every sidebar footer. The
 * initials (or the stella mark before an account is linked) show while the
 * picture loads, when there is none, and when it fails to load. It is
 * decoration: the name beside it says who it is.
 */
export const AccountAvatar = ({
  avatar,
  name,
  size = "md",
}: {
  avatar: string | null;
  /** `null` shows the stella mark: nothing is linked. */
  name: string | null;
  size?: "sm" | "md";
}) => (
  <Avatar
    aria-hidden="true"
    className={cn("border", size === "sm" ? "size-7" : "size-8")}
  >
    {avatar === null ? null : <AvatarImage alt="" src={avatar} />}
    <AvatarFallback className={size === "sm" ? "text-2xs" : "text-xs"}>
      {name === null ? (
        <StellaMark className={size === "sm" ? "size-3.5" : "size-4"} />
      ) : (
        getInitials(name)
      )}
    </AvatarFallback>
  </Avatar>
);
