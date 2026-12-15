import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { NotificationBellTrigger } from "./notification-panel";
import { Popover } from "./popover";

test("the bell announces the localized unread total without replacing its title", () => {
  const title = "Notifications";
  for (const unreadLabel of [null, "Notifications, 12 unread"]) {
    const markup = renderToStaticMarkup(
      <Popover>
        <NotificationBellTrigger title={title} unreadLabel={unreadLabel} />
      </Popover>,
    );

    expect(markup).toContain(`aria-label="${unreadLabel ?? title}"`);
    expect(markup).toContain(`title="${title}"`);
    expect(markup).toContain('aria-expanded="false"');
  }
});
