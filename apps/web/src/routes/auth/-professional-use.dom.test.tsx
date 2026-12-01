import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({
  url: "http://localhost:3000/auth/professional-use",
});
const { cleanup, render, screen, within } =
  await import("@testing-library/react");
const { Button } = await import("@stll/ui/button");
const messages = (await import("@/i18n/langs/en.json")).default;
const { ProfessionalUseDialog } = await import("./-professional-use.page");

afterEach(() => {
  cleanup();
});
afterAll(async () => {
  await unregisterDomEnvironment();
});

test("the statement is a confirmation dialog: title, plain body, sign out and agree", async () => {
  render(
    <ProfessionalUseDialog
      accept={<Button>{messages.auth.professionalUse.accept}</Button>}
      signOut={<Button variant="ghost">{messages.common.signOut}</Button>}
      statement={messages.auth.professionalUseStatement}
      title={messages.auth.professionalUse.title}
    />,
  );

  const dialog = await screen.findByRole("alertdialog", {
    name: messages.auth.professionalUse.title,
  });
  const description = dialog.querySelector(
    '[data-slot="alert-dialog-description"]',
  );
  expect(description?.textContent).toBe(messages.auth.professionalUseStatement);
  // The statement reads as the dialog's body, not as a box of its own.
  expect(dialog.querySelector('[data-slot="frame-panel"]')).toBeNull();
  expect(dialog.querySelector('[data-slot="alert-dialog-panel"]')).toBeNull();

  const actions = within(dialog)
    .getAllByRole("button")
    .map((button) => button.textContent);
  expect(actions).toEqual([
    messages.common.signOut,
    messages.auth.professionalUse.accept,
  ]);
  expect(messages.auth.professionalUse.accept).toBe("I agree");
});
