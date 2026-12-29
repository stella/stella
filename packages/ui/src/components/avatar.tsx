"use client";

import { Avatar as AvatarPrimitive } from "@base-ui/react/avatar";

import { cn } from "../lib/utils";

type AvatarProps = AvatarPrimitive.Root.Props & {
  /** `prose` sits inside running text and scales with it. */
  size?: "default" | "prose" | undefined;
};

const Avatar = ({ className, size = "default", ...props }: AvatarProps) => (
  <AvatarPrimitive.Root
    className={cn(
      "bg-background inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full align-middle select-none",
      size === "prose" ? "size-[1em]" : "size-8 text-xs font-medium",
      className,
    )}
    data-slot="avatar"
    {...props}
  />
);

const AvatarImage = ({ className, ...props }: AvatarPrimitive.Image.Props) => (
  <AvatarPrimitive.Image
    className={cn("size-full object-cover", className)}
    data-slot="avatar-image"
    {...props}
  />
);

const AvatarFallback = ({
  className,
  ...props
}: AvatarPrimitive.Fallback.Props) => (
  <AvatarPrimitive.Fallback
    className={cn(
      "bg-muted flex size-full items-center justify-center rounded-full",
      className,
    )}
    data-slot="avatar-fallback"
    {...props}
  />
);

export { Avatar, AvatarImage, AvatarFallback };
