import { forwardRef } from "react";

import { LeavesAppIcon } from "../icons";
import type { LucideIcon } from "../icons";
import { LEAVES_APP_DRAWING } from "../lib/leaves-app-drawing";
import { cn } from "../lib/utils";

/**
 * The one mark for "this leaves the app": an arrow up and out, towards the
 * text's end. On the website that means leaving stella; in the desktop app
 * and the Outlook add-in, stella's own website counts as leaving too.
 *
 * It is no mark for a page of stella that opens in a new tab (`NewTabIcon`)
 * or for a step further inside the app (an arrow or the panel).
 *
 * It takes everything an icon takes, so it also fits where an icon is passed
 * as a value, and it mirrors itself under RTL.
 */
export const LeavesAppMark: LucideIcon = forwardRef(
  ({ className, ...props }, ref) => (
    <LeavesAppIcon
      {...LEAVES_APP_DRAWING}
      {...props}
      className={cn("rtl:-scale-x-100", className)}
      ref={ref}
    />
  ),
);
LeavesAppMark.displayName = "LeavesAppMark";
