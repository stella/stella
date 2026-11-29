import type { ReactNode } from "react";

import { Keycaps } from "./Keycaps";
import type { Keycap } from "./Keycaps";

/** A settings row's keys as keycaps beside the button that changes them, so
 *  every shortcut setting reads and changes the same way. */
export const ShortcutKeysControl = ({
  caps,
  children,
}: {
  caps: readonly Keycap[];
  children: ReactNode;
}) => (
  <div className="flex shrink-0 items-center gap-2">
    <Keycaps caps={caps} />
    {children}
  </div>
);
