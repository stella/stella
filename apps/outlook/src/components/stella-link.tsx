import type { ComponentProps, Ref } from "react";

import { Button } from "@stll/ui/components/button";
import { LeavesAppMark } from "@stll/ui/leaves-app-mark";

/** A button that opens a page of stella in the browser. */
export const StellaLink = ({
  children,
  href,
  ref,
  variant = "outline",
}: Pick<ComponentProps<typeof Button>, "children" | "variant"> & {
  href: string;
  ref?: Ref<HTMLAnchorElement>;
}) => (
  <Button
    render={<a href={href} ref={ref} rel="noreferrer" target="_blank" />}
    size="sm"
    variant={variant}
  >
    {children}
    <LeavesAppMark />
  </Button>
);
