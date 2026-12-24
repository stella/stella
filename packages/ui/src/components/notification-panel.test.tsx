import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { NotificationBellTrigger } from "./notification-panel";
import { Popover } from "./popover";
import { SidebarProvider } from "./sidebar";

test("the bell announces the localized unread total without replacing its title", () => {
  const title = "Notifications";
  for (const unreadLabel of [null, "Notifications, 12 unread"]) {
    for (const placement of ["sidebar", "toolbar"] as const) {
      const markup = renderToStaticMarkup(
        <SidebarProvider onOpenChange={() => undefined} open>
          <Popover>
            <NotificationBellTrigger
              placement={placement}
              title={title}
              unreadLabel={unreadLabel}
            />
          </Popover>
        </SidebarProvider>,
      );

      expect(markup).toContain(`aria-label="${unreadLabel ?? title}"`);
      expect(markup).toContain(
        placement === "sidebar" ? `<span>${title}</span>` : `title="${title}"`,
      );
      expect(markup).toContain('aria-expanded="false"');
    }
  }
});
