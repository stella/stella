import type { PropsWithChildren } from "react";

import { Heading } from "./heading";

/**
 * A titled group of menu rows. Owns the group's inset, its heading and the
 * stack the rows sit in, so sibling lists in one panel share a rhythm; the rows
 * themselves carry `size="row"` (`MENU_ROW_CLASS_NAME`).
 */
const MenuSection = ({
  children,
  title,
}: PropsWithChildren<{ title: string }>) => (
  <section className="shrink-0 px-4 py-2" data-slot="menu-section">
    <Heading className="mb-1" level={3} tone="muted" variant="note">
      {title}
    </Heading>
    <div className="space-y-0.5">{children}</div>
  </section>
);

export { MenuSection };
