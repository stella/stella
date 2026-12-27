import { expect, test } from "bun:test";

import { countWaitsInsideAct } from "./waits-inside-act";

const count = (content: string) =>
  countWaitsInsideAct(content, "apps/web/src/dialog.dom.test.tsx");

test("counts each wait an act() scope encloses", () => {
  expect(
    count(`
      await act(async () => {
        fireEvent.click(await view.findByRole("button"));
        await waitFor(() => expect(sent).toHaveLength(1));
      });
      await testing.act(async () => {
        await testing.waitForElementToBeRemoved(dialog);
      });
    `),
  ).toBe(3);
});

test("leaves a wait beside act(), or act() inside a wait, alone", () => {
  expect(
    count(`
      const button = await view.findByRole("button");
      await act(async () => fireEvent.click(button));
      await waitFor(async () => {
        await act(async () => refresh());
        expect(sent).toHaveLength(1);
      });
    `),
  ).toBe(0);
});
