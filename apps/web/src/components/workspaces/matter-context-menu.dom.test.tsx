import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000" });
const { cleanup, render, screen } = await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { Menu, MenuTrigger, MenuPopup } = await import("@stll/ui/menu");
const { default: messages } = await import("@/i18n/langs/en.json");
const { MatterMenuItems } = await import("./matter-context-menu");

afterEach(() => cleanup());
afterAll(async () => await unregisterDomEnvironment());

const noop = () => undefined;
const showMenu = async (
  canUpdate: boolean,
  canDelete: boolean,
  archived = false,
) => {
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <Menu defaultOpen>
        <MenuTrigger>{messages.common.actions}</MenuTrigger>
        <MenuPopup>
          <MatterMenuItems
            canUpdate={canUpdate}
            canDelete={canDelete}
            {...(archived
              ? { isArchived: true as const, onUnarchive: noop }
              : { isArchived: false as const })}
            isPinned={false}
            onOpenInNewTab={noop}
            onRename={noop}
            onAddMember={noop}
            onCopyLink={noop}
            onTogglePin={noop}
            onDelete={noop}
            onArchive={noop}
          />
        </MenuPopup>
      </Menu>
    </IntlProvider>,
  );
  return await screen.findByRole("menu");
};

test.each([
  ["rename only", true, false],
  ["delete only", false, true],
  ["neither", false, false],
  ["both", true, true],
] as const)(
  "matter menu offers permitted actions only: %s",
  async (_label, canUpdate, canDelete) => {
    const menu = await showMenu(canUpdate, canDelete);
    const items = screen
      .getAllByRole("menuitem")
      .map((item) => item.textContent.trim());
    expect(items.includes(messages.common.rename)).toBe(canUpdate);
    expect(items.includes(messages.chat.share.addPeople)).toBe(canUpdate);
    expect(items.includes(messages.common.delete)).toBe(canDelete);
    expect(items.includes(messages.common.archive)).toBe(canUpdate);
    expect(items).toContain(messages.common.copyLink);
    expect(menu.querySelectorAll('[data-slot="menu-separator"]')).toHaveLength(
      canUpdate || canDelete ? 1 : 0,
    );
  },
);

test("an archived matter has no deletion hint without delete permission", async () => {
  const menu = await showMenu(false, false, true);
  expect(menu.textContent).not.toContain(
    messages.workspaces.unarchiveBeforeDelete,
  );
  expect(menu.textContent).not.toContain(messages.common.delete);
  expect(menu.querySelector('[data-slot="menu-separator"]')).toBeNull();
});
