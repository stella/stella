import { expect } from "@playwright/test";

import messages from "../../src/i18n/langs/en.json" with { type: "json" };
import { openSavedView } from "../helpers/saved-views";
import { test } from "../helpers/storm-watch-fixture";

test.use({ storageState: { cookies: [], origins: [] } });

for (const moves of [false, true]) {
  const title = moves
    ? "selects a newly visible tab while another view still overflows"
    : "selects the menu item when only the measuring copy has the tab";
  test(title, async ({ page }) => {
    await page.setContent(`
    <div data-slot="workspace-view-switcher">
      <div data-slot="workspace-view-measure" data-measured hidden>
        <button role="tab">Correspondence</button>
      </div>
      <button role="tab" aria-selected="false" hidden>Correspondence</button>
      <button data-slot="workspace-view-overflow-trigger">${messages.common.showMore}</button>
    </div>
    <dialog>
      <div role="menu">
        <button role="menuitem" data-view-overflow-item="letters">Correspondence</button>
        <button role="menuitem" data-view-overflow-item="notes">Notes</button>
      </div>
    </dialog>
    <script>
      const tab = document.querySelector('[aria-selected]');
      const menu = document.querySelector('dialog');
      document.querySelector('[data-slot="workspace-view-overflow-trigger"]').onclick = () => {
        menu.showModal();
        if (${String(moves)}) {
          tab.hidden = false;
          menu.querySelector('[data-view-overflow-item="letters"]').remove();
        }
      };
      menu.querySelector('[data-view-overflow-item="letters"]').onclick = () => {
        menu.close();
        tab.hidden = false;
        tab.setAttribute('aria-selected', 'true');
      };
      tab.onclick = () => tab.setAttribute('aria-selected', 'true');
    </script>
  `);

    const tab = await openSavedView(page, "Correspondence");
    await expect(page.getByRole("menu")).toBeHidden();
    await expect(tab).toHaveAttribute("aria-selected", "true");
  });
}
