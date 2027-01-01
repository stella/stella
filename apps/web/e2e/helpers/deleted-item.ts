import type { Page } from "@playwright/test";

import { answered } from "./answered";
import { expect } from "./test";

type DeletedItemOptions = {
  matterId: string;
  name: string;
  timeout: number;
};

/**
 * Confirms the deletion of one item and waits until the server has deleted it.
 * The notice comes first and offers Undo; the request leaves only as the
 * notice goes, so the notice alone does not prove a deletion.
 */
export const itemDeleted = async (
  page: Page,
  { matterId, name, timeout }: DeletedItemOptions,
  confirm: () => Promise<unknown>,
) =>
  await answered(
    page,
    { method: "DELETE", path: `/v1/entities/${matterId}`, timeout },
    async () => {
      await confirm();
      await expect(
        page
          .getByRole("dialog")
          .filter({ has: page.getByText("1 item deleted", { exact: true }) })
          .filter({ has: page.getByText(name, { exact: true }) }),
      ).toBeVisible({ timeout });
    },
  );
