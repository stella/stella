import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register();
const previousActEnvironment: unknown = Reflect.get(
  globalThis,
  "IS_REACT_ACT_ENVIRONMENT",
);
Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const { act, cleanup, fireEvent, render, waitFor, within } =
  await import("@testing-library/react");
const { Button } = await import("./button");
const { DestructiveConfirm } = await import("./destructive-confirm-dialog");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousActEnvironment);
  await unregisterDomEnvironment();
});

const page = () => within(document.body);
const button = (name: string) => page().getByRole("button", { name });
const isOpen = () => page().queryByRole("alertdialog") !== null;

const openDialog = async (onConfirm: () => Promise<unknown>) => {
  render(
    <DestructiveConfirm
      cancelLabel="Cancel"
      confirmLabel="Delete rate table"
      description="Its 3 rates go with it."
      failureMessage="Not deleted. Try again."
      onConfirm={onConfirm}
      title="Delete Standard 2026?"
      trigger={<Button>Open</Button>}
    />,
  );
  fireEvent.click(button("Open"));
  await page().findByRole("alertdialog", { name: "Delete Standard 2026?" });
};

describe("DestructiveConfirm", () => {
  test("runs nothing when cancelled", async () => {
    const onConfirm = mock(async () => undefined);
    await openDialog(onConfirm);
    fireEvent.click(button("Cancel"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  test("runs once for two presses, and closes only when it settles", async () => {
    const write = Promise.withResolvers<undefined>();
    const onConfirm = mock(async () => await write.promise);
    await openDialog(onConfirm);
    const confirm = button("Delete rate table");
    act(() => {
      confirm.click();
      confirm.click();
    });
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(isOpen()).toBe(true);
    await act(async () => {
      write.resolve(undefined);
      await write.promise;
    });
    await waitFor(() => expect(isOpen()).toBe(false));
  });

  test("keeps a failure on screen and can run again", async () => {
    const onConfirm = mock(async () => undefined);
    onConfirm.mockImplementationOnce(async () => {
      throw new TypeError("refused");
    });
    await openDialog(onConfirm);
    fireEvent.click(button("Delete rate table"));
    const alert = await page().findByRole("alert");
    expect(alert.textContent).toBe("Not deleted. Try again.");
    expect(isOpen()).toBe(true);
    fireEvent.click(button("Delete rate table"));
    await waitFor(() => expect(isOpen()).toBe(false));
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  test("shows a failure the action reports without throwing", async () => {
    await openDialog(async () => "failed");
    fireEvent.click(button("Delete rate table"));
    await page().findByRole("alert");
    expect(isOpen()).toBe(true);
  });

  test("stays open without its own message when the caller shows why", async () => {
    await openDialog(async () => "keep-open");
    await act(async () => {
      button("Delete rate table").click();
    });
    expect(isOpen()).toBe(true);
    expect(page().queryByRole("alert")).toBeNull();
  });
});
